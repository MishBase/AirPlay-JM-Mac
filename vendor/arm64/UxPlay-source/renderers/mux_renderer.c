/**
 * UxPlay - An open-source AirPlay mirroring server
 * Copyright (C) 2021-24 F. Duncanh
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation; either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin Street, Fifth Floor, Boston, MA 02110-1301  USA
 */

#include <gst/gst.h>
#include <gst/app/gstappsrc.h>
#include "mux_renderer.h"

#define SECOND_IN_NSECS 1000000000ULL

static logger_t *logger = NULL;
static const char *output_filename = NULL;
static int file_count = 0;
static gboolean no_audio = FALSE;
static gboolean no_video = FALSE;
static gboolean allow_audio = FALSE;
static gboolean audio_is_alac = FALSE;
static gboolean video_is_h265 = FALSE;
static gboolean capture_enabled = FALSE;
static gboolean codec_ready = FALSE;
static guint64 capture_video_packets = 0;
static guint64 capture_audio_packets = 0;
static gboolean waiting_for_keyframe = FALSE;

typedef struct mux_renderer_s {
    GstElement *pipeline;
    GstElement *video_appsrc;
    GstElement *audio_appsrc;
    GstElement *filesink;
    GstBus *bus;
    GstClockTime base_time;
    GstClockTime first_video_time;
    GstClockTime first_audio_time;
    gboolean audio_started;
    GstClockTime audio_gap_end;
    gboolean is_alac;
    gboolean is_h265;
} mux_renderer_t;

static mux_renderer_t *renderer = NULL;

static const char h264_caps[] = "video/x-h264,stream-format=(string)byte-stream,alignment=(string)au";
static const char h265_caps[] = "video/x-h265,stream-format=(string)byte-stream,alignment=(string)au";

static const char aac_eld_caps[] = "audio/mpeg,mpegversion=(int)4,channels=(int)2,rate=(int)44100,stream-format=raw,codec_data=(buffer)f8e85000";
static const char alac_caps[] = "audio/x-alac,mpegversion=(int)4,channels=(int)2,rate=(int)44100,stream-format=raw,codec_data=(buffer)"
                                "00000024""616c6163""00000000""00000160""0010280a""0e0200ff""00000000""00000000""0000ac44";

static gboolean has_codec_keyframe(const unsigned char *data, int data_len) {
    gboolean has_sps = FALSE, has_pps = FALSE, has_idr = FALSE, has_vps = FALSE;
    for (int i = 0; i + 4 < data_len; i++) {
        if (data[i] != 0 || data[i + 1] != 0) continue;
        int header = -1;
        if (data[i + 2] == 1) header = i + 3;
        else if (data[i + 2] == 0 && data[i + 3] == 1) header = i + 4;
        if (header < 0 || header >= data_len) continue;
        int type = video_is_h265 ? (data[header] >> 1) & 0x3f : data[header] & 0x1f;
        if (video_is_h265) {
            if (type == 32) has_vps = TRUE;
            if (type == 33) has_sps = TRUE;
            if (type == 34) has_pps = TRUE;
            if (type == 19 || type == 20) has_idr = TRUE;
        } else {
            if (type == 7) has_sps = TRUE;
            if (type == 8) has_pps = TRUE;
            if (type == 5) has_idr = TRUE;
        }
    }
    return has_sps && has_pps && has_idr && (!video_is_h265 || has_vps);
}

/* called once when uxplay first starts */
void mux_renderer_init(logger_t *render_logger, const char *filename, bool use_audio, bool use_video) {
    logger = render_logger;
    no_audio = !use_audio;
    allow_audio = use_audio;
    no_video = !use_video;
    waiting_for_keyframe = FALSE;
    if (no_audio && no_video) {
        logger_log(logger, LOGGER_INFO, "both audio and video rendering are disabled: nothing to record: (not starting mux renderer)");
        return;
    } else if (no_audio) {
        logger_log(logger, LOGGER_INFO, "audio rendering is disabled: video only will be recorded");
    } else if (no_video) {
        logger_log(logger, LOGGER_INFO, "video rendering is disabled: audio only will be recorded");
    }
    output_filename = filename ;
    file_count = 0;
    capture_enabled = FALSE;
    codec_ready = FALSE;
    logger_log(logger, LOGGER_INFO, "Mux renderer initialized: %s", output_filename);
}

static
void mux_renderer_start(void) {
    GError *error = NULL;
    GstCaps *video_caps = NULL;
    GstCaps *audio_caps = NULL;

    if (!capture_enabled || !codec_ready || waiting_for_keyframe) return;
    if (renderer && renderer->pipeline) {
        logger_log(logger, LOGGER_DEBUG, "Mux renderer already running");
        return;
    }

    mux_renderer_destroy();
    
    renderer = g_new0(mux_renderer_t, 1);
    renderer->base_time = GST_CLOCK_TIME_NONE;
    renderer->first_video_time = GST_CLOCK_TIME_NONE;
    renderer->first_audio_time = GST_CLOCK_TIME_NONE;
    renderer->audio_started = FALSE;
    renderer->audio_gap_end = 0;
    capture_video_packets = 0;
    capture_audio_packets = 0;
    renderer->pipeline = NULL;
    renderer->video_appsrc = NULL;
    renderer->audio_appsrc = NULL;
    renderer->is_alac = audio_is_alac;
    renderer->is_h265 = video_is_h265;

    file_count++;
    GString *filename = g_string_new("");
    g_string_append(filename, g_strdup_printf("%s.%d.", output_filename, file_count));
    if (!no_video && !audio_is_alac) {
        if (video_is_h265) {
            g_string_append(filename,"H265.");
        } else {
            g_string_append(filename,"H264.");
        }
    } if (!no_audio) {
        if (audio_is_alac) {
            g_string_append(filename,"ALAC.");
        } else {
            g_string_append(filename,"AAC.");
        }
    }
    g_string_append(filename, "mp4");
    
    GString *launch = g_string_new("");

    if (!no_video && !audio_is_alac) {
        g_string_append(launch, "appsrc name=video_src format=time is-live=true ! queue ! ");
        if (video_is_h265) {
            g_string_append(launch, "h265parse ! ");
        } else {
            g_string_append(launch, "h264parse ! ");
        }
        g_string_append(launch, "mux. ");
    }
    if (!no_audio) {
        g_string_append(launch, "appsrc name=audio_src format=time is-live=true ! queue ! ");
        if (!audio_is_alac ) {
            g_string_append(launch, "aacparse ! queue ! ");
        }
        g_string_append(launch, "mux. ");
    }
    /*
     * Write the recording incrementally instead of holding it until the muxer
     * closes the file.
     *
     * A default mp4mux keeps everything until EOS, when it finally writes the
     * moov atom. Nothing reaches the disk before that: a recording killed
     * after half a minute leaves a zero-byte file, and there is nothing for a
     * repair tool to work with because the data never left memory. If the
     * receiver process dies -- and it can, on a GStreamer teardown fault --
     * the whole session's recording goes with it.
     *
     * fragment-mode=first-moov-then-finalise writes a moov up front and then
     * fragments as it goes, so the file is readable from the first seconds
     * onward, and on a clean stop it is finalised into an ordinary MP4. So the
     * normal case still produces a conventional file, and an abrupt death now
     * costs at most the last fragment instead of everything.
     */
    g_string_append(launch,
                    "mp4mux name=mux fragment-duration=2000 "
                    "fragment-mode=first-moov-then-finalise "
                    "! filesink name=filesink");

    logger_log(logger, LOGGER_DEBUG, "created Mux pipeline: %s", launch->str);

    renderer->pipeline = gst_parse_launch(launch->str, &error);

    g_string_free(launch, TRUE);
    if (error) {
        logger_log(logger, LOGGER_ERR, "Mux pipeline error: %s", error->message);
        g_clear_error(&error);
        g_string_free(filename, TRUE);
        return;
    }

    if (!no_video && !audio_is_alac) {
        renderer->video_appsrc = gst_bin_get_by_name(GST_BIN(renderer->pipeline), "video_src");
        if (renderer->is_h265) {
            video_caps = gst_caps_from_string(h265_caps);
        } else {
            video_caps = gst_caps_from_string(h264_caps);
        }
        g_object_set(renderer->video_appsrc, "caps", video_caps, NULL);
        gst_caps_unref(video_caps);
    }

    if (!no_audio) {
        renderer->audio_appsrc = gst_bin_get_by_name(GST_BIN(renderer->pipeline), "audio_src");
        if (audio_is_alac) {
            audio_caps = gst_caps_from_string(alac_caps);
        } else {
            audio_caps = gst_caps_from_string(aac_eld_caps);
        }
        g_object_set(renderer->audio_appsrc, "caps", audio_caps, NULL);
        gst_caps_unref(audio_caps);	
    }

    renderer->filesink = gst_bin_get_by_name(GST_BIN(renderer->pipeline), "filesink");
    g_object_set(renderer->filesink, "location", filename->str, NULL);
    renderer->bus = gst_element_get_bus(renderer->pipeline);

    if (gst_element_set_state(renderer->pipeline, GST_STATE_PLAYING) == GST_STATE_CHANGE_FAILURE) {
        logger_log(logger, LOGGER_ERR, "Mux pipeline could not start");
    }
    logger_log(logger, LOGGER_INFO, "Started recording to: %s", filename->str);
    g_string_free(filename, TRUE);
}

/* called by audio_get_format callback in uxplay.cpp, from raop_handlers.h */
void mux_renderer_choose_audio_codec(unsigned char audio_ct) {
    if (no_audio) {
        return;
    }
    audio_is_alac = (audio_ct == 2);
    if (renderer && renderer->is_alac != audio_is_alac) {
        logger_log(logger, LOGGER_DEBUG, "Audio codec changed, recreating mux renderer");
        mux_renderer_destroy();
    }
    if (audio_ct == 2) {
        codec_ready = TRUE;
        mux_renderer_start();
    }
}

/* called by video_set_codec calback in uxplay.cpp, from raop_rtp_mirror */
void mux_renderer_choose_video_codec(bool is_h265) {
    video_is_h265 = is_h265;
    codec_ready = TRUE;
    if (renderer && renderer->pipeline && renderer->is_h265 != video_is_h265) {
        logger_log(logger, LOGGER_DEBUG, "Video codec changed, recreating mux renderer");
        mux_renderer_destroy();
    }
    logger_log(logger, LOGGER_DEBUG, "Mux renderer video codec: h265=%s", is_h265 ? "true" : "false");
    if (!waiting_for_keyframe) mux_renderer_start();
}

void mux_renderer_set_capture(bool enabled) {
    if (capture_enabled == enabled) return;
    capture_enabled = enabled;
    if (enabled) {
        waiting_for_keyframe = TRUE;
        no_audio = !allow_audio;
    }
    else {
        waiting_for_keyframe = FALSE;
        mux_renderer_stop();
    }
}

/* called by video_process callback in uxplay.cpp*/
void mux_renderer_push_video(unsigned char *data, int data_len, uint64_t ntp_time) {
    if (no_video) {
        return;
    }
    gboolean configured_keyframe = has_codec_keyframe(data, data_len);
    if (waiting_for_keyframe) {
        if (!configured_keyframe) return;
        waiting_for_keyframe = FALSE;
        mux_renderer_start();
        logger_log(logger, LOGGER_INFO, "Recorder started at fresh phone keyframe");
    }
    if (!renderer || !renderer->pipeline || !renderer->video_appsrc) return;
    if (capture_video_packets++ == 0) {
        logger_log(logger, LOGGER_INFO, "Recorder received first phone video packet (%d bytes)", data_len);
    }

    GstBuffer *buffer = gst_buffer_new_allocate(NULL, data_len, NULL);
    if (!buffer) {
        return;
    }
    gst_buffer_fill(buffer, 0, data, data_len);

    if (renderer->base_time == GST_CLOCK_TIME_NONE) {
        renderer->base_time = (GstClockTime)ntp_time;
        renderer->first_video_time = (GstClockTime)ntp_time;
    }

    GstClockTime pts = (GstClockTime)ntp_time - renderer->base_time;
    GST_BUFFER_PTS(buffer) = pts;
    GST_BUFFER_DTS(buffer) = pts;
    GstFlowReturn flow = gst_app_src_push_buffer(GST_APP_SRC(renderer->video_appsrc), buffer);
    if (flow != GST_FLOW_OK) logger_log(logger, LOGGER_ERR, "Recorder video push failed: %s", gst_flow_get_name(flow));
    if (renderer->audio_appsrc && !renderer->audio_started &&
        pts > renderer->audio_gap_end + GST_SECOND / 2) {
        GstClockTime end = pts;
        GstEvent *gap = gst_event_new_gap(renderer->audio_gap_end, end - renderer->audio_gap_end);
        if (gst_element_send_event(renderer->audio_appsrc, gap)) renderer->audio_gap_end = end;
    }
}

/* called by audio_process callback in uxplay.cpp*/
void mux_renderer_push_audio(unsigned char *data, int data_len, uint64_t ntp_time) {
    if (no_audio) {
        return;
    }
    if (!renderer || !renderer->pipeline || !renderer->audio_appsrc) return;
    if (capture_audio_packets++ == 0) {
        logger_log(logger, LOGGER_INFO, "Recorder received first phone audio packet (%d bytes)", data_len);
    }

    if (!renderer->audio_started && renderer->first_video_time != GST_CLOCK_TIME_NONE) {
        renderer->audio_started = TRUE;
        renderer->first_audio_time = (GstClockTime)ntp_time;
    }

    GstBuffer *buffer = gst_buffer_new_allocate(NULL, data_len, NULL);
    if (!buffer) return;

    gst_buffer_fill(buffer, 0, data, data_len);

    if (renderer->base_time == GST_CLOCK_TIME_NONE) {
        renderer->base_time = (GstClockTime)ntp_time;
    }

    GstClockTime pts = (GstClockTime)ntp_time - renderer->base_time;
    GST_BUFFER_PTS(buffer) = pts;
    GST_BUFFER_DTS(buffer) = pts;

    GstFlowReturn flow = gst_app_src_push_buffer(GST_APP_SRC(renderer->audio_appsrc), buffer);
    if (flow != GST_FLOW_OK) logger_log(logger, LOGGER_ERR, "Recorder audio push failed: %s", gst_flow_get_name(flow));
}

/* called by conn_destroy callback in uxplay.cpp, and when video resets */
void mux_renderer_stop(void) {
    if (!renderer || !renderer->pipeline) return;

    if (renderer->video_appsrc) {
        gst_app_src_end_of_stream(GST_APP_SRC(renderer->video_appsrc));
    }
    if (renderer->audio_appsrc) {
        gst_app_src_end_of_stream(GST_APP_SRC(renderer->audio_appsrc));
    }

    GstMessage *msg = gst_bus_timed_pop_filtered(renderer->bus, 5 * GST_SECOND,
        GST_MESSAGE_EOS | GST_MESSAGE_ERROR);
    if (msg) {
        if (GST_MESSAGE_TYPE(msg) == GST_MESSAGE_ERROR) {
            GError *error = NULL;
            gchar *detail = NULL;
            gst_message_parse_error(msg, &error, &detail);
            logger_log(logger, LOGGER_ERR, "Mux pipeline error: %s (%s)", error ? error->message : "unknown", detail ? detail : "no detail");
            g_clear_error(&error);
            g_free(detail);
        }
        gst_message_unref(msg);
    } else {
        logger_log(logger, LOGGER_WARNING, "Mux pipeline did not reach EOS within five seconds");
    }
    logger_log(logger, LOGGER_INFO, "Recorder received %llu video and %llu audio packets", (unsigned long long) capture_video_packets, (unsigned long long) capture_audio_packets);

    gst_element_set_state(renderer->pipeline, GST_STATE_NULL);

    if (renderer->video_appsrc) {
        gst_object_unref(renderer->video_appsrc);
        renderer->video_appsrc = NULL;
    }
    if (renderer->audio_appsrc) {
        gst_object_unref(renderer->audio_appsrc);
        renderer->audio_appsrc = NULL;
    }
    gst_object_unref(renderer->filesink);
    renderer->filesink = NULL;
    gst_object_unref(renderer->bus);
    renderer->bus = NULL;
    gst_object_unref(renderer->pipeline);
    renderer->pipeline = NULL;

    renderer->base_time = GST_CLOCK_TIME_NONE;
    logger_log(logger, LOGGER_INFO, "Stopped recording");
}

void mux_renderer_destroy(void) {
    mux_renderer_stop();
    if (renderer) {
        g_free(renderer);
        renderer = NULL;
    }
}
