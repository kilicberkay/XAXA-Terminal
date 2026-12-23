#include "freerdp_bridge.h"

#include <ctype.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <winpr/crt.h>
#include <winpr/handle.h>
#include <winpr/string.h>
#include <winpr/synch.h>
#include <winpr/sysinfo.h>
#include <winpr/wtsapi.h>

#include <freerdp/addin.h>
#include <freerdp/channels/channels.h>
#include <freerdp/channels/cliprdr.h>
#include <freerdp/channels/disp.h>
#include <freerdp/channels/rdpgfx.h>
#include <freerdp/client.h>
#include <freerdp/client/channels.h>
#include <freerdp/client/cliprdr.h>
#include <freerdp/client/cmdline.h>
#include <freerdp/client/disp.h>
#include <freerdp/client/rdpgfx.h>
#include <freerdp/client/rdpsnd.h>
#include <freerdp/codec/audio.h>
#include <freerdp/codec/color.h>
#include <freerdp/codec/region.h>
#include <freerdp/constants.h>
#include <freerdp/error.h>
#include <freerdp/event.h>
#include <freerdp/freerdp.h>
#include <freerdp/gdi/gdi.h>
#include <freerdp/gdi/gfx.h>
#include <freerdp/graphics.h>
#include <freerdp/input.h>
#include <freerdp/primitives.h>
#include <freerdp/scancode.h>
#include <freerdp/settings.h>
#include <freerdp/update.h>

#ifdef XAXA_HAS_AVCODEC
#include <dlfcn.h>
#include <pthread.h>
#include <libavcodec/avcodec.h>
#include <libavutil/frame.h>
#include <libavutil/hwcontext.h>
#include <libavutil/mem.h>
#include <libavutil/opt.h>

/*
 * libavcodec is loaded at runtime (dlopen), never linked: its file name changes with every FFmpeg
 * major version (.so.60 on Ubuntu 24.04, .so.63 on Arch), and a hard link would keep the whole bridge
 * from loading. Struct layouts are only stable within one major version, so fields beyond the
 * long-stable AVFrame/AVPacket prefix are touched only when the loaded major matches the headers
 * (same_abi); otherwise options go through av_opt_set and decoding stays in software.
 */
typedef struct {
    int loaded;
    int same_abi;
    unsigned (*avcodec_version)(void);
    unsigned (*avutil_version)(void);
    const AVCodec* (*avcodec_find_decoder)(enum AVCodecID);
    AVCodecContext* (*avcodec_alloc_context3)(const AVCodec*);
    int (*avcodec_open2)(AVCodecContext*, const AVCodec*, AVDictionary**);
    void (*avcodec_free_context)(AVCodecContext**);
    int (*avcodec_send_packet)(AVCodecContext*, const AVPacket*);
    int (*avcodec_receive_frame)(AVCodecContext*, AVFrame*);
    enum AVPixelFormat (*avcodec_default_get_format)(struct AVCodecContext*, const enum AVPixelFormat*);
    const AVCodecHWConfig* (*avcodec_get_hw_config)(const AVCodec*, int);
    AVPacket* (*av_packet_alloc)(void);
    void (*av_packet_free)(AVPacket**);
    void (*av_packet_unref)(AVPacket*);
    int (*av_new_packet)(AVPacket*, int);
    AVFrame* (*av_frame_alloc)(void);
    void (*av_frame_free)(AVFrame**);
    void (*av_frame_unref)(AVFrame*);
    void* (*av_malloc)(size_t);
    void* (*av_mallocz)(size_t);
    void (*av_free)(void*);
    AVBufferRef* (*av_buffer_ref)(const AVBufferRef*);
    void (*av_buffer_unref)(AVBufferRef**);
    int (*av_hwdevice_ctx_create)(AVBufferRef**, enum AVHWDeviceType, const char*, AVDictionary*, int);
    int (*av_hwframe_transfer_data)(AVFrame*, const AVFrame*, int);
    int (*av_opt_set)(void*, const char*, const char*, int);
    int (*av_opt_set_int)(void*, const char*, int64_t, int);
} XaxaAv;

static XaxaAv g_av;

static void* xaxa_av_open(void) {
    char name[96];
    /* The major version the headers describe first, then newer and older ones. */
    int majors[16];
    int n = 0;
    majors[n++] = LIBAVCODEC_VERSION_MAJOR;
    for (int m = 64; m >= 58; --m) {
        if (m != LIBAVCODEC_VERSION_MAJOR) majors[n++] = m;
    }
    for (int i = 0; i < n; ++i) {
#ifdef __APPLE__
        static const char* dirs[] = {"", "/opt/homebrew/lib/", "/usr/local/lib/"};
        for (size_t d = 0; d < sizeof(dirs) / sizeof(dirs[0]); ++d) {
            snprintf(name, sizeof(name), "%slibavcodec.%d.dylib", dirs[d], majors[i]);
            void* h = dlopen(name, RTLD_NOW | RTLD_LOCAL);
            if (h) return h;
        }
#else
        snprintf(name, sizeof(name), "libavcodec.so.%d", majors[i]);
        void* h = dlopen(name, RTLD_NOW | RTLD_LOCAL);
        if (h) return h;
#endif
    }
    return NULL;
}

/* Loads libavcodec once; 0 when it is missing or lacks a needed function (FreeRDP then decodes H.264 itself). */
static void xaxa_av_init(void) {
    void* h = xaxa_av_open();
    if (!h) return;
    int ok = 1;
    /* dlsym on the libavcodec handle also finds the libavutil functions it depends on. */
#define XAXA_AV_SYM(name) \
    do { \
        *(void**)(&g_av.name) = dlsym(h, #name); \
        if (!g_av.name) ok = 0; \
    } while (0)
    XAXA_AV_SYM(avcodec_version);
    XAXA_AV_SYM(avutil_version);
    XAXA_AV_SYM(avcodec_find_decoder);
    XAXA_AV_SYM(avcodec_alloc_context3);
    XAXA_AV_SYM(avcodec_open2);
    XAXA_AV_SYM(avcodec_free_context);
    XAXA_AV_SYM(avcodec_send_packet);
    XAXA_AV_SYM(avcodec_receive_frame);
    XAXA_AV_SYM(avcodec_default_get_format);
    XAXA_AV_SYM(avcodec_get_hw_config);
    XAXA_AV_SYM(av_packet_alloc);
    XAXA_AV_SYM(av_packet_free);
    XAXA_AV_SYM(av_packet_unref);
    XAXA_AV_SYM(av_new_packet);
    XAXA_AV_SYM(av_frame_alloc);
    XAXA_AV_SYM(av_frame_free);
    XAXA_AV_SYM(av_frame_unref);
    XAXA_AV_SYM(av_malloc);
    XAXA_AV_SYM(av_mallocz);
    XAXA_AV_SYM(av_free);
    XAXA_AV_SYM(av_buffer_ref);
    XAXA_AV_SYM(av_buffer_unref);
    XAXA_AV_SYM(av_hwdevice_ctx_create);
    XAXA_AV_SYM(av_hwframe_transfer_data);
    XAXA_AV_SYM(av_opt_set);
    XAXA_AV_SYM(av_opt_set_int);
#undef XAXA_AV_SYM
    if (!ok) {
        dlclose(h);
        memset(&g_av, 0, sizeof(g_av));
        return;
    }
    g_av.same_abi = (int)(g_av.avcodec_version() >> 16) == LIBAVCODEC_VERSION_MAJOR &&
                    (int)(g_av.avutil_version() >> 16) == LIBAVUTIL_VERSION_MAJOR;
    g_av.loaded = 1;
}

static int xaxa_av_load(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    return pthread_once(&once, xaxa_av_init) == 0 && g_av.loaded;
}

/* Every FFmpeg call below goes through the loaded table. */
#define avcodec_find_decoder g_av.avcodec_find_decoder
#define avcodec_alloc_context3 g_av.avcodec_alloc_context3
#define avcodec_open2 g_av.avcodec_open2
#define avcodec_free_context g_av.avcodec_free_context
#define avcodec_send_packet g_av.avcodec_send_packet
#define avcodec_receive_frame g_av.avcodec_receive_frame
#define avcodec_default_get_format g_av.avcodec_default_get_format
#define avcodec_get_hw_config g_av.avcodec_get_hw_config
#define av_packet_alloc g_av.av_packet_alloc
#define av_packet_free g_av.av_packet_free
#define av_packet_unref g_av.av_packet_unref
#define av_new_packet g_av.av_new_packet
#define av_frame_alloc g_av.av_frame_alloc
#define av_frame_free g_av.av_frame_free
#define av_frame_unref g_av.av_frame_unref
#define av_malloc g_av.av_malloc
#define av_mallocz g_av.av_mallocz
#define av_free g_av.av_free
#define av_buffer_ref g_av.av_buffer_ref
#define av_buffer_unref g_av.av_buffer_unref
#define av_hwdevice_ctx_create g_av.av_hwdevice_ctx_create
#define av_hwframe_transfer_data g_av.av_hwframe_transfer_data
#define av_opt_set g_av.av_opt_set
#define av_opt_set_int g_av.av_opt_set_int
#endif

#define XAXA_CTX_MAGIC      0x58415841u
#define XAXA_CF_DIB         8u
#define XAXA_CF_UNICODETEXT 13u
#define XAXA_CLIP_KIND_TEXT 0u
#define XAXA_CLIP_KIND_PNG  1u
#define XAXA_CLIP_KIND_DIB  2u
/* Same as LATE_CLIPBOARD in rdp.rs */
#define XAXA_CLIP_LATE_MS   2000u
#define XAXA_MAX_RDPSND_DEV 4
#define XAXA_MAX_YUV_SURFS  16

typedef enum {
    CMD_POINTER = 1,
    CMD_KEY,
    CMD_UNICODE,
    CMD_SYNC_LOCKS,
    CMD_RELEASE_ALL,
    CMD_RESIZE,
    CMD_SET_MONITORS,
    CMD_CLIPBOARD_SEND,
    CMD_SET_CLIPBOARD_ENABLED,
    CMD_FETCH_MISSED_CLIPBOARD,
    CMD_REPAINT_FULL,
    CMD_RECORD_SNAPSHOT,
    CMD_SET_OUTPUT_VISIBLE
} XaxaCmdKind;

typedef struct XaxaCmd {
    struct XaxaCmd* next;
    XaxaCmdKind kind;
    union {
        struct {
            uint16_t x;
            uint16_t y;
            uint8_t buttons;
            uint8_t pure_move;
            int16_t wheel_delta;
            int16_t wheel_x;
        } pointer;
        struct {
            uint8_t scancode;
            uint8_t extended;
            uint8_t down;
        } key;
        struct {
            uint16_t code_unit;
            uint8_t down;
        } unicode;
        struct {
            uint8_t scroll_lock;
            uint8_t num_lock;
            uint8_t caps_lock;
        } locks;
        struct {
            uint32_t width;
            uint32_t height;
            uint32_t scale_factor;
        } resize;
        struct {
            XaxaRdpMonitor* items;
            size_t count;
        } monitors;
        struct {
            char* utf8;
            size_t len;
        } clip;
        struct {
            uint8_t enabled;
            uint8_t leaving;
        } flag;
        struct {
            uint64_t tag;
        } repaint;
    } u;
} XaxaCmd;

typedef struct {
    rdpsndDevicePlugin* device;
    pcPlay orig_play;
    pcPlayEx orig_play_ex;
    pcFree orig_free;
} XaxaRdpsndHook;

#ifdef XAXA_HAS_AVCODEC
typedef struct {
    AVCodecContext* ctx;
    AVBufferRef* hw_dev;
    enum AVPixelFormat hw_pix_fmt;
    AVFrame* hw_frame;
    AVFrame* sw_frame;
    AVFrame* yuv_frame;
    AVFrame* normalized; /* Borrowed view, valid until the next decode. */
    uint8_t* nv12_u;
    uint8_t* nv12_v;
    size_t nv12_c_cap;
    uint8_t hw_failed;
    uint8_t using_hw;
} XaxaH264Dec;

typedef struct {
    uint16_t surface_id;
    uint8_t active;
    uint8_t has_yuv420;
    uint8_t has_yuv444;
    XaxaH264Dec dec_main;
    XaxaH264Dec dec_aux;
    AVPacket* pkt;
    uint8_t* yuv444[3];
    uint32_t yuv444_stride[3];
    uint32_t yuv444_w;
    uint32_t yuv444_h;
    REGION16 yuv_dirty; /* Exact pixel region where YUV planes are newer than gsurf->data */
} XaxaYuvSurface;
#endif

typedef struct {
    rdpContext context;
    uint32_t magic;

    XaxaRdpCallbacks callbacks;
    char* pinned_cert_fp;
    uint8_t enable_server_pointer;
    uint8_t gpu_video;
    /* RDPGFX is up without our hooks: FreeRDP's gdi composes it, so stats_codec stays empty. */
    uint8_t gfx_gdi_active;

    /* Handshake cert rejection details */
    uint8_t cert_rejected;
    uint8_t gateway_cert_rejected;
    uint8_t cert_is_changed;
    char cert_fp[128];

    /* Channel contexts */
    DispClientContext* disp;
    CliprdrClientContext* cliprdr;
    uint8_t disp_ready;
    uint8_t clip_ready;
    uint32_t disp_max_monitors;

    /* Pending display layout if resize requested before DISP channel ready */
    DISPLAY_CONTROL_MONITOR_LAYOUT* pending_monitors;
    uint32_t pending_monitor_count;

    /* Clipboard state */
    CRITICAL_SECTION clip_lock;
    uint8_t clipboard_enabled;
    /* The server's clipboard currently is the text this session announced. */
    uint8_t clip_owner;
    uint8_t clip_use_long_format_names;
    uint8_t pending_clip_kind;
    uint8_t clip_inflight;
    uint8_t discard_clip;
    /* Text copied on the server that was not taken over because the sync was off. */
    uint8_t clip_missed;
    /* The tab was left with a text request open: until then its answer is still delivered, once. */
    uint64_t clip_late_until;
    uint8_t queued_clip_kind;
    uint32_t queued_clip_fmt;
    char* local_clip_utf8;
    size_t local_clip_len;
    /* local_clip_utf8 is from before the sync went off: the server cannot fetch it until it is on again. */
    uint8_t clip_held;

    /* Per-tab audio mute state (intercepts rdpsnd device plugin) */
    atomic_int audio_muted;
    CRITICAL_SECTION rdpsnd_lock;
    /* GPU video: guards gfx and yuv_surfs between the channel thread and the session thread. */
    CRITICAL_SECTION gfx_lock;
    XaxaRdpsndHook rdpsnd_hooks[XAXA_MAX_RDPSND_DEV];
    uint8_t* silence_buf;
    size_t silence_cap;

    /* Real wire network & frame stats */
    uint64_t stats_last_tick_ms;
    uint64_t stats_wire_bytes;
    uint32_t stats_frames;
    /* The last report was that nothing happens: not repeated every second. */
    uint8_t stats_idle_sent;
    char stats_codec[16];
    uint8_t stats_hw_decode;

    /* Saved GDI BeginPaint/EndPaint hooks */
    pBeginPaint orig_begin_paint;
    pEndPaint orig_end_paint;

#ifdef XAXA_HAS_AVCODEC
    /* Direct RDPGFX H.264 -> YUV420/YUV444 GPU shader hooks */
    RdpgfxClientContext* gfx;
    pcRdpgfxSurfaceCommand orig_gfx_surface_command;
    pcRdpgfxDeleteSurface orig_gfx_delete_surface;
    pcRdpgfxResetGraphics orig_gfx_reset_graphics;
    pcRdpgfxSurfaceToSurface orig_gfx_surface_to_surface;
    pcRdpgfxSurfaceToCache orig_gfx_surface_to_cache;
    pcRdpgfxCacheToSurface orig_gfx_cache_to_surface;
    pcRdpgfxSolidFill orig_gfx_solid_fill;
    pcRdpgfxEndFrame orig_gfx_end_frame;
    XaxaYuvSurface yuv_surfs[XAXA_MAX_YUV_SURFS];
#endif

    /* Input tracking (for diffing mouse buttons & ReleaseAll) */
    uint16_t mouse_x;
    uint16_t mouse_y;
    uint8_t mouse_buttons;
    uint64_t pressed_keys[8]; /* 512 bits: [0..255] normal, [256..511] extended */

    /* Event loop wakeup & thread-safe command queue */
    HANDLE wakeup_event;
    atomic_int stop_requested;
    CRITICAL_SECTION cmd_lock;
    atomic_int queue_failed;
    uint8_t queued_buttons;
    uint64_t pressed_unicode[1024];
    size_t cmd_count;
    size_t cmd_bytes;
    XaxaCmd* cmd_head;
    XaxaCmd* cmd_tail;
} XaxaRdpContext;

struct XaxaRdpSession {
    freerdp* instance;
};

typedef struct {
    rdpPointer base;
    uint8_t* rgba;
    size_t rgba_len;
} XaxaRdpPointer;

/* ---------- Helpers ---------- */

static void copy_cstr(char* dst, size_t cap, const char* src) {
    if (!dst || cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t n = strlen(src);
    if (n >= cap) n = cap - 1;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

/* Normalizes a SHA-256 hex fingerprint (with or without colons, any case)
 * into uppercase colon-separated "AA:BB:..." form matching Xaxa's vault format. */
static void normalize_sha256_fp(const char* raw, char* out, size_t out_cap) {
    if (!out || out_cap == 0) return;
    out[0] = '\0';
    if (!raw) return;

    char hex[65];
    size_t hex_len = 0;
    for (const char* p = raw; *p != '\0' && hex_len < 64; ++p) {
        if (isxdigit((unsigned char)*p)) {
            hex[hex_len++] = (char)toupper((unsigned char)*p);
        }
    }
    hex[hex_len] = '\0';

    if (hex_len != 64) {
        copy_cstr(out, out_cap, raw);
        return;
    }

    size_t pos = 0;
    for (size_t i = 0; i < 64 && pos + 3 < out_cap; i += 2) {
        if (i > 0) {
            out[pos++] = ':';
        }
        out[pos++] = hex[i];
        out[pos++] = hex[i + 1];
    }
    out[pos] = '\0';
}

static uint32_t clamp_even_dim(uint32_t v) {
    if (v < DISPLAY_CONTROL_MIN_MONITOR_WIDTH) v = DISPLAY_CONTROL_MIN_MONITOR_WIDTH;
    if (v > DISPLAY_CONTROL_MAX_MONITOR_WIDTH) v = DISPLAY_CONTROL_MAX_MONITOR_WIDTH;
    if ((v & 1u) != 0u) v -= 1u;
    return v;
}

static void free_cmd(XaxaCmd* cmd) {
    if (!cmd) return;
    if (cmd->kind == CMD_SET_MONITORS) {
        free(cmd->u.monitors.items);
    } else if (cmd->kind == CMD_CLIPBOARD_SEND) {
        free(cmd->u.clip.utf8);
    }
    free(cmd);
}

int32_t xaxa_freerdp_pending_commands(XaxaRdpSession* sess) {
    if (!sess || !sess->instance || !sess->instance->context) return -1;
    XaxaRdpContext* xctx = (XaxaRdpContext*)sess->instance->context;
    EnterCriticalSection(&xctx->cmd_lock);
    int32_t count = atomic_load(&xctx->queue_failed) ? -1 : (int32_t)xctx->cmd_count;
    LeaveCriticalSection(&xctx->cmd_lock);
    return count;
}

static XaxaCmd* new_cmd(XaxaRdpSession* sess) {
    XaxaCmd* cmd = (XaxaCmd*)calloc(1, sizeof(XaxaCmd));
    if (!cmd && sess && sess->instance && sess->instance->context) {
        XaxaRdpContext* xctx = (XaxaRdpContext*)sess->instance->context;
        atomic_store(&xctx->queue_failed, 1);
    }
    return cmd;
}

static void enqueue_cmd(XaxaRdpSession* sess, XaxaCmd* cmd) {
    if (!sess || !sess->instance || !sess->instance->context || !cmd) {
        free_cmd(cmd);
        return;
    }
    XaxaRdpContext* xctx = (XaxaRdpContext*)sess->instance->context;
    cmd->next = NULL;

    EnterCriticalSection(&xctx->cmd_lock);
    /* Do not merge press and release positions with the moves that follow. */
    if (cmd->kind == CMD_POINTER) {
        cmd->u.pointer.pure_move = cmd->u.pointer.buttons == xctx->queued_buttons &&
            cmd->u.pointer.wheel_delta == 0 && cmd->u.pointer.wheel_x == 0;
        xctx->queued_buttons = cmd->u.pointer.buttons;
    } else if (cmd->kind == CMD_RELEASE_ALL) {
        xctx->queued_buttons = 0;
    }
    if (cmd->kind == CMD_POINTER && cmd->u.pointer.pure_move &&
        xctx->cmd_tail && xctx->cmd_tail->kind == CMD_POINTER &&
        xctx->cmd_tail->u.pointer.pure_move) {
        xctx->cmd_tail->u.pointer.x = cmd->u.pointer.x;
        xctx->cmd_tail->u.pointer.y = cmd->u.pointer.y;
        LeaveCriticalSection(&xctx->cmd_lock);
        free(cmd);
        if (xctx->wakeup_event) (void)SetEvent(xctx->wakeup_event);
        return;
    }

    /* Coalesce consecutive record snapshot ticks so recording never piles up. */
    if (cmd->kind == CMD_RECORD_SNAPSHOT &&
        xctx->cmd_tail &&
        xctx->cmd_tail->kind == CMD_RECORD_SNAPSHOT) {
        LeaveCriticalSection(&xctx->cmd_lock);
        free(cmd);
        return;
    }

    size_t bytes = cmd->kind == CMD_CLIPBOARD_SEND ? cmd->u.clip.len : 0;
    if (xctx->cmd_count >= 2048 || bytes > 8u * 1024u * 1024u - xctx->cmd_bytes) {
        atomic_store(&xctx->queue_failed, 1);
        LeaveCriticalSection(&xctx->cmd_lock);
        free_cmd(cmd);
        (void)SetEvent(xctx->wakeup_event);
        return;
    }
    xctx->cmd_count++;
    xctx->cmd_bytes += bytes;
    if (xctx->cmd_tail) {
        xctx->cmd_tail->next = cmd;
    } else {
        xctx->cmd_head = cmd;
    }
    xctx->cmd_tail = cmd;
    LeaveCriticalSection(&xctx->cmd_lock);

    if (xctx->wakeup_event) {
        (void)SetEvent(xctx->wakeup_event);
    }
}

static void maybe_emit_stats(XaxaRdpContext* xctx) {
    if (!xctx || !xctx->callbacks.on_stats) return;
    uint64_t now = GetTickCount64();
    if (xctx->stats_last_tick_ms == 0) {
        xctx->stats_last_tick_ms = now;
        return;
    }
    uint64_t elapsed = now - xctx->stats_last_tick_ms;
    if (elapsed < 1000u) return;

    uint32_t fps = (uint32_t)((xctx->stats_frames * 1000ULL) / elapsed);
    uint64_t bps = (xctx->stats_wire_bytes * 1000ULL) / elapsed;
    const char* codec = xctx->stats_codec[0] != '\0' ? xctx->stats_codec : xctx->gfx_gdi_active ? "GFX" : "GDI";
    uint8_t idle = fps == 0 && bps == 0;
    if (!idle || !xctx->stats_idle_sent)
        xctx->callbacks.on_stats(xctx->callbacks.userdata, fps, bps, codec, xctx->stats_hw_decode);
    xctx->stats_idle_sent = idle;
    xctx->stats_last_tick_ms = now;
    xctx->stats_frames = 0;
    xctx->stats_wire_bytes = 0;
}

/* ---------- Per-Tab RDPSND Mute Interceptor ---------- */

static XaxaRdpContext* rdpsnd_to_xctx(rdpsndDevicePlugin* device) {
    if (!device || !device->rdpsnd) return NULL;
    rdpContext* rctx = freerdp_rdpsnd_get_context(device->rdpsnd);
    if (!rctx) return NULL;
    XaxaRdpContext* xctx = (XaxaRdpContext*)rctx;
    if (xctx->magic != XAXA_CTX_MAGIC) return NULL;
    return xctx;
}

static const uint8_t* ensure_silence_buf(XaxaRdpContext* xctx, size_t size) {
    if (size == 0) return NULL;
    if (xctx->silence_cap < size) {
        uint8_t* grown = (uint8_t*)calloc(1, size);
        if (!grown) return NULL;
        free(xctx->silence_buf);
        xctx->silence_buf = grown;
        xctx->silence_cap = size;
    }
    return xctx->silence_buf;
}

static UINT xaxa_rdpsnd_play(rdpsndDevicePlugin* device, const BYTE* data, size_t size) {
    XaxaRdpContext* xctx = rdpsnd_to_xctx(device);
    if (!xctx) return CHANNEL_RC_OK;

    pcPlay orig = NULL;
    EnterCriticalSection(&xctx->rdpsnd_lock);
    for (int i = 0; i < XAXA_MAX_RDPSND_DEV; ++i) {
        if (xctx->rdpsnd_hooks[i].device == device) {
            orig = xctx->rdpsnd_hooks[i].orig_play;
            break;
        }
    }
    if (!orig) {
        LeaveCriticalSection(&xctx->rdpsnd_lock);
        return CHANNEL_RC_OK;
    }
    if (atomic_load(&xctx->audio_muted)) {
        const uint8_t* silence = ensure_silence_buf(xctx, size);
        if (silence) {
            UINT rc = orig(device, silence, size);
            LeaveCriticalSection(&xctx->rdpsnd_lock);
            return rc;
        }
        LeaveCriticalSection(&xctx->rdpsnd_lock);
        return CHANNEL_RC_OK;
    }
    LeaveCriticalSection(&xctx->rdpsnd_lock);
    return orig(device, data, size);
}

static UINT xaxa_rdpsnd_play_ex(
    rdpsndDevicePlugin* device,
    const AUDIO_FORMAT* format,
    const BYTE* data,
    size_t size
) {
    XaxaRdpContext* xctx = rdpsnd_to_xctx(device);
    if (!xctx) return CHANNEL_RC_OK;

    pcPlayEx orig = NULL;
    EnterCriticalSection(&xctx->rdpsnd_lock);
    for (int i = 0; i < XAXA_MAX_RDPSND_DEV; ++i) {
        if (xctx->rdpsnd_hooks[i].device == device) {
            orig = xctx->rdpsnd_hooks[i].orig_play_ex;
            break;
        }
    }
    if (!orig) {
        LeaveCriticalSection(&xctx->rdpsnd_lock);
        return CHANNEL_RC_OK;
    }
    if (atomic_load(&xctx->audio_muted)) {
        if (!format || format->wFormatTag == WAVE_FORMAT_PCM) {
            const uint8_t* silence = ensure_silence_buf(xctx, size);
            if (silence) {
                UINT rc = orig(device, format, silence, size);
                LeaveCriticalSection(&xctx->rdpsnd_lock);
                return rc;
            }
        }
        LeaveCriticalSection(&xctx->rdpsnd_lock);
        return CHANNEL_RC_OK;
    }
    LeaveCriticalSection(&xctx->rdpsnd_lock);
    return orig(device, format, data, size);
}

static void xaxa_rdpsnd_free(rdpsndDevicePlugin* device) {
    XaxaRdpContext* xctx = rdpsnd_to_xctx(device);
    pcFree orig = NULL;
    if (xctx) {
        EnterCriticalSection(&xctx->rdpsnd_lock);
        for (int i = 0; i < XAXA_MAX_RDPSND_DEV; ++i) {
            if (xctx->rdpsnd_hooks[i].device == device) {
                orig = xctx->rdpsnd_hooks[i].orig_free;
                memset(&xctx->rdpsnd_hooks[i], 0, sizeof(xctx->rdpsnd_hooks[i]));
                break;
            }
        }
        LeaveCriticalSection(&xctx->rdpsnd_lock);
    }
    if (orig) {
        orig(device);
    }
}

static _Thread_local PREGISTERRDPSNDDEVICE tls_orig_register_rdpsnd = NULL;
static _Thread_local PFREERDP_RDPSND_DEVICE_ENTRY tls_orig_rdpsnd_entry = NULL;

static void xaxa_register_rdpsnd_device(rdpsndPlugin* rdpsnd, rdpsndDevicePlugin* device) {
    if (rdpsnd && device) {
        rdpContext* rctx = freerdp_rdpsnd_get_context(rdpsnd);
        if (rctx) {
            XaxaRdpContext* xctx = (XaxaRdpContext*)rctx;
            if (xctx->magic == XAXA_CTX_MAGIC) {
                EnterCriticalSection(&xctx->rdpsnd_lock);
                for (int i = 0; i < XAXA_MAX_RDPSND_DEV; ++i) {
                    if (xctx->rdpsnd_hooks[i].device == NULL) {
                        xctx->rdpsnd_hooks[i].device = device;
                        xctx->rdpsnd_hooks[i].orig_play = device->Play;
                        xctx->rdpsnd_hooks[i].orig_play_ex = device->PlayEx;
                        xctx->rdpsnd_hooks[i].orig_free = device->Free;
                        if (device->Play) device->Play = xaxa_rdpsnd_play;
                        if (device->PlayEx) device->PlayEx = xaxa_rdpsnd_play_ex;
                        if (device->Free) device->Free = xaxa_rdpsnd_free;
                        break;
                    }
                }
                LeaveCriticalSection(&xctx->rdpsnd_lock);
            }
        }
    }
    if (tls_orig_register_rdpsnd) {
        tls_orig_register_rdpsnd(rdpsnd, device);
    }
}

static UINT VCAPITYPE xaxa_rdpsnd_subsystem_entry(PFREERDP_RDPSND_DEVICE_ENTRY_POINTS pEntryPoints) {
    PFREERDP_RDPSND_DEVICE_ENTRY orig_entry = tls_orig_rdpsnd_entry;
    tls_orig_rdpsnd_entry = NULL;
    if (!orig_entry || !pEntryPoints) return ERROR_INTERNAL_ERROR;

    FREERDP_RDPSND_DEVICE_ENTRY_POINTS wrapped = *pEntryPoints;
    PREGISTERRDPSNDDEVICE prev_reg = tls_orig_register_rdpsnd;
    tls_orig_register_rdpsnd = pEntryPoints->pRegisterRdpsndDevice;
    wrapped.pRegisterRdpsndDevice = xaxa_register_rdpsnd_device;

    UINT rc = orig_entry(&wrapped);
    tls_orig_register_rdpsnd = prev_reg;
    return rc;
}

static PVIRTUALCHANNELENTRY xaxa_addin_provider(
    LPCSTR pszName,
    LPCSTR pszSubsystem,
    LPCSTR pszType,
    DWORD dwFlags
) {
    PVIRTUALCHANNELENTRY entry =
        freerdp_channels_load_static_addin_entry(pszName, pszSubsystem, pszType, dwFlags);
    if (entry &&
        pszName && strcmp(pszName, "rdpsnd") == 0 &&
        pszSubsystem && pszSubsystem[0] != '\0' &&
        strcmp(pszSubsystem, "fake") != 0) {
        tls_orig_rdpsnd_entry = (PFREERDP_RDPSND_DEVICE_ENTRY)entry;
        return (PVIRTUALCHANNELENTRY)xaxa_rdpsnd_subsystem_entry;
    }
    return entry;
}

static INIT_ONCE g_addin_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK register_addin_once(PINIT_ONCE once, PVOID param, PVOID* context) {
    (void)once;
    (void)param;
    (void)context;
    (void)freerdp_register_addin_provider(xaxa_addin_provider, 0);
    return TRUE;
}

/* ---------- Pointer Callbacks ---------- */

static BOOL xaxa_pointer_new(rdpContext* context, rdpPointer* pointer) {
    if (!context || !pointer) return FALSE;
    XaxaRdpPointer* xp = (XaxaRdpPointer*)pointer;
    xp->rgba = NULL;
    xp->rgba_len = 0;

    if (pointer->width == 0 || pointer->height == 0 ||
        pointer->width > 384 || pointer->height > 384) {
        return TRUE;
    }

    size_t len = (size_t)pointer->width * (size_t)pointer->height * 4u;
    uint8_t* buf = (uint8_t*)calloc(1, len);
    if (!buf) return FALSE;

    const gdiPalette* pal = context->gdi ? &context->gdi->palette : NULL;
    if (!freerdp_image_copy_from_pointer_data(
            buf,
            PIXEL_FORMAT_RGBA32,
            pointer->width * 4u,
            0,
            0,
            pointer->width,
            pointer->height,
            pointer->xorMaskData,
            pointer->lengthXorMask,
            pointer->andMaskData,
            pointer->lengthAndMask,
            pointer->xorBpp,
            pal)) {
        free(buf);
        return TRUE;
    }
    xp->rgba = buf;
    xp->rgba_len = len;
    return TRUE;
}

static void xaxa_pointer_free(rdpContext* context, rdpPointer* pointer) {
    (void)context;
    if (!pointer) return;
    XaxaRdpPointer* xp = (XaxaRdpPointer*)pointer;
    free(xp->rgba);
    xp->rgba = NULL;
    xp->rgba_len = 0;
}

static BOOL xaxa_pointer_set(rdpContext* context, rdpPointer* pointer) {
    if (!context || !pointer) return TRUE;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    if (!xctx->enable_server_pointer || !xctx->callbacks.on_cursor) return TRUE;
    XaxaRdpPointer* xp = (XaxaRdpPointer*)pointer;
    if (xp->rgba && xp->rgba_len > 0) {
        xctx->callbacks.on_cursor(
            xctx->callbacks.userdata,
            XAXA_CURSOR_BITMAP,
            (uint16_t)pointer->width,
            (uint16_t)pointer->height,
            (uint16_t)pointer->xPos,
            (uint16_t)pointer->yPos,
            xp->rgba,
            xp->rgba_len
        );
    }
    return TRUE;
}

static BOOL xaxa_pointer_set_null(rdpContext* context) {
    if (!context) return TRUE;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    if (xctx->enable_server_pointer && xctx->callbacks.on_cursor) {
        xctx->callbacks.on_cursor(xctx->callbacks.userdata, XAXA_CURSOR_HIDDEN, 0, 0, 0, 0, NULL, 0);
    }
    return TRUE;
}

static BOOL xaxa_pointer_set_default(rdpContext* context) {
    if (!context) return TRUE;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    if (xctx->enable_server_pointer && xctx->callbacks.on_cursor) {
        xctx->callbacks.on_cursor(xctx->callbacks.userdata, XAXA_CURSOR_DEFAULT, 0, 0, 0, 0, NULL, 0);
    }
    return TRUE;
}

static BOOL xaxa_pointer_set_position(rdpContext* context, UINT32 x, UINT32 y) {
    (void)context;
    (void)x;
    (void)y;
    return TRUE;
}

/* ---------- GDI Paint & Resize Callbacks ---------- */

static BOOL xaxa_begin_paint(rdpContext* context) {
    if (!context) return FALSE;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    if (xctx->orig_begin_paint) {
        return xctx->orig_begin_paint(context);
    }
    if (context->gdi && context->gdi->primary && context->gdi->primary->hdc &&
        context->gdi->primary->hdc->hwnd) {
        HGDI_WND hwnd = context->gdi->primary->hdc->hwnd;
        if (hwnd->invalid) hwnd->invalid->null = TRUE;
        hwnd->ninvalid = 0;
    }
    return TRUE;
}

static int clamp_gdi_rect(rdpGdi* gdi, INT32 rx, INT32 ry, INT32 rw, INT32 rh, XaxaRdpDirtyRect* out) {
    if (!gdi || rw <= 0 || rh <= 0 || gdi->width <= 0 || gdi->height <= 0) return 0;

    INT32 x0 = rx < 0 ? 0 : rx;
    INT32 y0 = ry < 0 ? 0 : ry;
    INT32 x1 = rx + rw;
    INT32 y1 = ry + rh;
    if (x1 > gdi->width) x1 = gdi->width;
    if (y1 > gdi->height) y1 = gdi->height;
    if (x1 <= x0 || y1 <= y0) return 0;

    out->x = (uint16_t)x0;
    out->y = (uint16_t)y0;
    out->w = (uint16_t)(x1 - x0);
    out->h = (uint16_t)(y1 - y0);
    return 1;
}

static BOOL xaxa_end_paint(rdpContext* context) {
    if (!context) return FALSE;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    rdpGdi* gdi = context->gdi;

    if (gdi && gdi->primary && gdi->primary->hdc && gdi->primary->hdc->hwnd) {
        HGDI_WND hwnd = gdi->primary->hdc->hwnd;
        if (!xctx->stats_codec[0] &&
            (hwnd->ninvalid > 0 || (hwnd->invalid && !hwnd->invalid->null))) {
            xctx->stats_frames++;
        }
        if (xctx->callbacks.on_paint_batch && gdi->primary_buffer) {
            XaxaRdpDirtyRect batch[64];
            size_t count = 0;

            if (hwnd->ninvalid > 0 && hwnd->cinvalid) {
                for (INT32 i = 0; i < hwnd->ninvalid; ++i) {
                    GDI_RGN* r = &hwnd->cinvalid[i];
                    if (!r->null && clamp_gdi_rect(gdi, r->x, r->y, r->w, r->h, &batch[count])) {
                        count++;
                        if (count == 64) {
                            xctx->callbacks.on_paint_batch(
                                xctx->callbacks.userdata,
                                gdi->primary_buffer,
                                gdi->stride,
                                batch,
                                count
                            );
                            count = 0;
                        }
                    }
                }
            } else if (hwnd->invalid && !hwnd->invalid->null) {
                if (clamp_gdi_rect(
                        gdi,
                        hwnd->invalid->x,
                        hwnd->invalid->y,
                        hwnd->invalid->w,
                        hwnd->invalid->h,
                        &batch[0])) {
                    count = 1;
                }
            }

            if (count > 0) {
                xctx->callbacks.on_paint_batch(
                    xctx->callbacks.userdata,
                    gdi->primary_buffer,
                    gdi->stride,
                    batch,
                    count
                );
            }
        }
        if (hwnd->invalid) hwnd->invalid->null = TRUE;
        hwnd->ninvalid = 0;
    }

    if (xctx->orig_end_paint) {
        return xctx->orig_end_paint(context);
    }
    return TRUE;
}

static BOOL xaxa_desktop_resize(rdpContext* context) {
    if (!context || !context->gdi || !context->settings) return FALSE;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    rdpGdi* gdi = context->gdi;
    UINT32 w = freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopWidth);
    UINT32 h = freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopHeight);
    if (w == 0 && gdi->width > 0) w = (UINT32)gdi->width;
    if (h == 0 && gdi->height > 0) h = (UINT32)gdi->height;
    if (w == 0 || h == 0) return TRUE;

    if ((UINT32)gdi->width != w || (UINT32)gdi->height != h) {
        if (!gdi_resize(gdi, w, h)) {
            return FALSE;
        }
    }
    if (xctx->callbacks.on_resize && gdi->width > 0 && gdi->height > 0) {
        xctx->callbacks.on_resize(xctx->callbacks.userdata, (uint16_t)gdi->width, (uint16_t)gdi->height);
    }
    return TRUE;
}

/* ---------- Display Control (RDPEDISP) ---------- */

static void notify_capabilities(XaxaRdpContext* xctx) {
    if (xctx->callbacks.on_capabilities) {
        xctx->callbacks.on_capabilities(xctx->callbacks.userdata, xctx->disp_ready, xctx->clip_ready);
    }
}

static void send_or_queue_monitors(XaxaRdpContext* xctx, DISPLAY_CONTROL_MONITOR_LAYOUT* layouts, uint32_t count);

static UINT xaxa_disp_caps(
    DispClientContext* disp,
    UINT32 max_num_monitors,
    UINT32 max_area_a,
    UINT32 max_area_b
) {
    (void)max_area_a;
    (void)max_area_b;
    if (!disp || !disp->custom) return CHANNEL_RC_OK;
    XaxaRdpContext* xctx = (XaxaRdpContext*)disp->custom;
    /* Runs on the dynamic channel thread, send_or_queue_monitors also on the session thread. */
    EnterCriticalSection(&xctx->cmd_lock);
    xctx->disp_max_monitors = max_num_monitors > 0 ? max_num_monitors : 1u;
    xctx->disp_ready = 1;
    UINT32 count = xctx->pending_monitor_count;
    DISPLAY_CONTROL_MONITOR_LAYOUT* pending = xctx->pending_monitors;
    xctx->pending_monitors = NULL;
    xctx->pending_monitor_count = 0;
    LeaveCriticalSection(&xctx->cmd_lock);
    notify_capabilities(xctx);

    send_or_queue_monitors(xctx, pending, count);
    return CHANNEL_RC_OK;
}

/* ---------- Clipboard (CLIPRDR) ---------- */

static UINT xaxa_clip_send_client_caps(CliprdrClientContext* clip, XaxaRdpContext* xctx) {
    CLIPRDR_CAPABILITIES caps;
    CLIPRDR_GENERAL_CAPABILITY_SET general;
    memset(&caps, 0, sizeof(caps));
    memset(&general, 0, sizeof(general));
    general.capabilitySetType = CB_CAPSTYPE_GENERAL;
    general.capabilitySetLength = CB_CAPSTYPE_GENERAL_LEN;
    general.version = CB_CAPS_VERSION_2;
    general.generalFlags = xctx->clip_use_long_format_names ? CB_USE_LONG_FORMAT_NAMES : 0u;
    caps.cCapabilitiesSets = 1;
    caps.capabilitySets = (CLIPRDR_CAPABILITY_SET*)&general;
    if (clip->ClientCapabilities) {
        return clip->ClientCapabilities(clip, &caps);
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_clip_send_format_list(CliprdrClientContext* clip, uint8_t has_unicode_text) {
    CLIPRDR_FORMAT format;
    memset(&format, 0, sizeof(format));
    format.formatId = XAXA_CF_UNICODETEXT;
    format.formatName = NULL;

    CLIPRDR_FORMAT_LIST list;
    memset(&list, 0, sizeof(list));
    list.common.msgType = CB_FORMAT_LIST;
    if (has_unicode_text) {
        list.numFormats = 1;
        list.formats = &format;
    } else {
        list.numFormats = 0;
        list.formats = NULL;
    }
    if (clip->ClientFormatList) {
        return clip->ClientFormatList(clip, &list);
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_clip_server_caps(
    CliprdrClientContext* clip,
    const CLIPRDR_CAPABILITIES* capabilities
) {
    if (!clip || !clip->custom || !capabilities) return CHANNEL_RC_OK;
    XaxaRdpContext* xctx = (XaxaRdpContext*)clip->custom;
    xctx->clip_use_long_format_names = 0;
    for (UINT32 i = 0; i < capabilities->cCapabilitiesSets; ++i) {
        const CLIPRDR_CAPABILITY_SET* set = &capabilities->capabilitySets[i];
        if (set->capabilitySetType == CB_CAPSTYPE_GENERAL &&
            set->capabilitySetLength >= sizeof(CLIPRDR_GENERAL_CAPABILITY_SET)) {
            const CLIPRDR_GENERAL_CAPABILITY_SET* gen = (const CLIPRDR_GENERAL_CAPABILITY_SET*)set;
            if ((gen->generalFlags & CB_USE_LONG_FORMAT_NAMES) != 0) {
                xctx->clip_use_long_format_names = 1;
            }
        }
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_clip_monitor_ready(
    CliprdrClientContext* clip,
    const CLIPRDR_MONITOR_READY* monitorReady
) {
    (void)monitorReady;
    if (!clip || !clip->custom) return CHANNEL_RC_OK;
    XaxaRdpContext* xctx = (XaxaRdpContext*)clip->custom;
    UINT rc = xaxa_clip_send_client_caps(clip, xctx);
    if (rc != CHANNEL_RC_OK) return rc;

    xctx->clip_ready = 1;

    EnterCriticalSection(&xctx->clip_lock);
    /* Not held: synced, or sent by the user while the sync is off. */
    uint8_t has_text = (!xctx->clip_held && xctx->local_clip_utf8 && xctx->local_clip_len > 0) ? 1 : 0;
    xctx->clip_owner = has_text;
    LeaveCriticalSection(&xctx->clip_lock);
    /* Only now: after this, a sync that goes off again counts its text as announced. */
    notify_capabilities(xctx);
    return xaxa_clip_send_format_list(clip, has_text);
}

static UINT request_clip_format(CliprdrClientContext* clip, uint32_t fmt) {
    XaxaRdpContext* xctx = (XaxaRdpContext*)clip->custom;
    CLIPRDR_FORMAT_DATA_REQUEST req = { 0 };
    req.common.msgType = CB_FORMAT_DATA_REQUEST;
    req.requestedFormatId = fmt;
    UINT rc = clip->ClientFormatDataRequest(clip, &req);
    if (rc != CHANNEL_RC_OK) {
        EnterCriticalSection(&xctx->clip_lock);
        xctx->clip_inflight = 0;
        xctx->queued_clip_fmt = 0;
        LeaveCriticalSection(&xctx->clip_lock);
    }
    return rc;
}

static UINT want_clip_format(CliprdrClientContext* clip, uint32_t req_fmt, uint8_t req_kind) {
    XaxaRdpContext* xctx = (XaxaRdpContext*)clip->custom;
    if (!clip->ClientFormatDataRequest) return CHANNEL_RC_OK;
    /* The response carries no format id. Do not send a new request before the previous response is consumed. */
    EnterCriticalSection(&xctx->clip_lock);
    if (!xctx->clipboard_enabled) {
        xctx->clip_missed = req_fmt != 0 && req_kind == XAXA_CLIP_KIND_TEXT;
        req_fmt = 0;
    }
    if (xctx->clip_inflight) {
        xctx->discard_clip = 1;
        xctx->queued_clip_fmt = req_fmt;
        xctx->queued_clip_kind = req_kind;
        req_fmt = 0;
    } else if (req_fmt) {
        xctx->clip_inflight = 1;
        xctx->discard_clip = 0;
        xctx->pending_clip_kind = req_kind;
    }
    LeaveCriticalSection(&xctx->clip_lock);
    return req_fmt ? request_clip_format(clip, req_fmt) : CHANNEL_RC_OK;
}

static UINT xaxa_clip_server_format_list(
    CliprdrClientContext* clip,
    const CLIPRDR_FORMAT_LIST* formatList
) {
    if (!clip || !clip->custom || !formatList) return CHANNEL_RC_OK;
    XaxaRdpContext* xctx = (XaxaRdpContext*)clip->custom;

    CLIPRDR_FORMAT_LIST_RESPONSE resp;
    memset(&resp, 0, sizeof(resp));
    resp.common.msgType = CB_FORMAT_LIST_RESPONSE;
    resp.common.msgFlags = CB_RESPONSE_OK;
    if (clip->ClientFormatListResponse) {
        UINT rc = clip->ClientFormatListResponse(clip, &resp);
        if (rc != CHANNEL_RC_OK) return rc;
    }

    EnterCriticalSection(&xctx->clip_lock);
    xctx->clip_owner = 0;
    xctx->clip_missed = 0;
    /* An open request would now be answered with something copied after the tab was left. */
    xctx->clip_late_until = 0;
    LeaveCriticalSection(&xctx->clip_lock);

    uint32_t req_fmt = 0;
    uint8_t req_kind = XAXA_CLIP_KIND_TEXT;
    uint32_t png_fmt = 0;
    uint8_t has_dib = 0;

    for (UINT32 i = 0; i < formatList->numFormats; ++i) {
        const CLIPRDR_FORMAT* fmt = &formatList->formats[i];
        if (fmt->formatId == XAXA_CF_UNICODETEXT) {
            req_fmt = XAXA_CF_UNICODETEXT;
            req_kind = XAXA_CLIP_KIND_TEXT;
            break;
        }
        if (fmt->formatName &&
            (strcmp(fmt->formatName, "PNG") == 0 || strcmp(fmt->formatName, "image/png") == 0)) {
            png_fmt = fmt->formatId;
        } else if (fmt->formatId == XAXA_CF_DIB) {
            has_dib = 1;
        }
    }

    if (req_fmt == 0 && xctx->callbacks.on_clipboard_image) {
        if (png_fmt != 0) {
            req_fmt = png_fmt;
            req_kind = XAXA_CLIP_KIND_PNG;
        } else if (has_dib) {
            req_fmt = XAXA_CF_DIB;
            req_kind = XAXA_CLIP_KIND_DIB;
        }
    }

    return want_clip_format(clip, req_fmt, req_kind);
}

static UINT xaxa_clip_server_format_list_response(
    CliprdrClientContext* clip,
    const CLIPRDR_FORMAT_LIST_RESPONSE* response
) {
    (void)clip;
    (void)response;
    return CHANNEL_RC_OK;
}

static UINT xaxa_clip_server_format_data_request(
    CliprdrClientContext* clip,
    const CLIPRDR_FORMAT_DATA_REQUEST* request
) {
    if (!clip || !clip->custom || !request || !clip->ClientFormatDataResponse) {
        return CHANNEL_RC_OK;
    }
    XaxaRdpContext* xctx = (XaxaRdpContext*)clip->custom;

    CLIPRDR_FORMAT_DATA_RESPONSE resp;
    memset(&resp, 0, sizeof(resp));
    resp.common.msgType = CB_FORMAT_DATA_RESPONSE;

    WCHAR* wide = NULL;
    size_t wide_chars = 0;

    EnterCriticalSection(&xctx->clip_lock);
    if (request->requestedFormatId == XAXA_CF_UNICODETEXT &&
        xctx->local_clip_utf8 && !xctx->clip_held) {
        wide = ConvertUtf8NToWCharAlloc(xctx->local_clip_utf8, xctx->local_clip_len, &wide_chars);
        if (!xctx->clipboard_enabled) {
            free(xctx->local_clip_utf8);
            xctx->local_clip_utf8 = NULL;
            xctx->local_clip_len = 0;
        }
    }
    LeaveCriticalSection(&xctx->clip_lock);

    if (wide) {
        /* Include NUL terminator (2 bytes) as Windows expects for CF_UNICODETEXT. */
        size_t byte_len = (wide_chars + 1u) * sizeof(WCHAR);
        resp.common.msgFlags = CB_RESPONSE_OK;
        resp.common.dataLen = (UINT32)byte_len;
        resp.requestedFormatData = (const BYTE*)wide;
        UINT rc = clip->ClientFormatDataResponse(clip, &resp);
        free(wide);
        return rc;
    }

    resp.common.msgFlags = CB_RESPONSE_FAIL;
    resp.common.dataLen = 0;
    resp.requestedFormatData = NULL;
    return clip->ClientFormatDataResponse(clip, &resp);
}

static UINT xaxa_clip_server_format_data_response(
    CliprdrClientContext* clip,
    const CLIPRDR_FORMAT_DATA_RESPONSE* response
) {
    if (!clip || !clip->custom || !response) return CHANNEL_RC_OK;
    XaxaRdpContext* xctx = (XaxaRdpContext*)clip->custom;
    EnterCriticalSection(&xctx->clip_lock);
    uint8_t kind = xctx->pending_clip_kind;
    uint8_t late = !xctx->clipboard_enabled && xctx->clip_late_until > GetTickCount64();
    uint8_t deliver = xctx->clip_inflight && (xctx->clipboard_enabled || late) && !xctx->discard_clip;
    /* Too late: fetched when the sync is on again. */
    if (xctx->clip_late_until && !xctx->clipboard_enabled && !late) xctx->clip_missed = 1;
    xctx->clip_late_until = 0;
    uint32_t next = xctx->clipboard_enabled ? xctx->queued_clip_fmt : 0;
    xctx->clip_inflight = next != 0;
    xctx->pending_clip_kind = xctx->queued_clip_kind;
    xctx->queued_clip_fmt = 0;
    xctx->discard_clip = 0;
    LeaveCriticalSection(&xctx->clip_lock);
    if (next) return request_clip_format(clip, next);
    if (!deliver || (response->common.msgFlags & CB_RESPONSE_FAIL) != 0 ||
        !response->requestedFormatData || response->common.dataLen < 2) return CHANNEL_RC_OK;

    if (kind == XAXA_CLIP_KIND_PNG || kind == XAXA_CLIP_KIND_DIB) {
        uint8_t is_png = kind == XAXA_CLIP_KIND_PNG;
        if (xctx->callbacks.on_clipboard_image) {
            xctx->callbacks.on_clipboard_image(
                xctx->callbacks.userdata,
                is_png,
                response->requestedFormatData,
                (size_t)response->common.dataLen
            );
        }
        return CHANNEL_RC_OK;
    }

    if (response->common.dataLen > 16u * 1024u * 1024u || response->common.dataLen % sizeof(WCHAR)) return CHANNEL_RC_OK;
    size_t wlen = response->common.dataLen / sizeof(WCHAR);
    /* Trim trailing NULs */
    const WCHAR* wptr = (const WCHAR*)response->requestedFormatData;
    while (wlen > 0 && wptr[wlen - 1] == 0) {
        wlen--;
    }

    size_t utf8_len = 0;
    char* utf8 = ConvertWCharNToUtf8Alloc(wptr, wlen, &utf8_len);
    if (!utf8) return CHANNEL_RC_OK;

    /* Record as latest clipboard content so focus re-sync doesn't bounce it back */
    EnterCriticalSection(&xctx->clip_lock);
    if (!xctx->clipboard_enabled && !late) {
        LeaveCriticalSection(&xctx->clip_lock);
        free(utf8);
        return CHANNEL_RC_OK;
    }
    free(xctx->local_clip_utf8);
    xctx->local_clip_utf8 = (char*)malloc(utf8_len + 1u);
    if (xctx->local_clip_utf8) {
        memcpy(xctx->local_clip_utf8, utf8, utf8_len);
        xctx->local_clip_utf8[utf8_len] = '\0';
        xctx->local_clip_len = utf8_len;
    } else {
        xctx->local_clip_len = 0;
    }
    LeaveCriticalSection(&xctx->clip_lock);

    if (xctx->callbacks.on_clipboard_text) {
        xctx->callbacks.on_clipboard_text(xctx->callbacks.userdata, utf8, utf8_len);
    }
    free(utf8);
    return CHANNEL_RC_OK;
}

/* ---------- Direct RDPGFX H.264 -> YUV420/YUV444 GPU Pipeline ---------- */

#ifdef XAXA_HAS_AVCODEC
static void h264_dec_free(XaxaH264Dec* d) {
    if (!d) return;
    if (d->ctx) avcodec_free_context(&d->ctx);
    if (d->hw_dev) av_buffer_unref(&d->hw_dev);
    if (d->hw_frame) av_frame_free(&d->hw_frame);
    if (d->sw_frame) av_frame_free(&d->sw_frame);
    if (d->yuv_frame) av_frame_free(&d->yuv_frame);
    if (d->nv12_u) av_free(d->nv12_u);
    if (d->nv12_v) av_free(d->nv12_v);
    memset(d, 0, sizeof(*d));
    d->hw_pix_fmt = AV_PIX_FMT_NONE;
}

static void yuv_surface_reset(XaxaYuvSurface* ys) {
    if (!ys) return;
    h264_dec_free(&ys->dec_main);
    h264_dec_free(&ys->dec_aux);
    if (ys->pkt) av_packet_free(&ys->pkt);
    for (int p = 0; p < 3; ++p) {
        if (ys->yuv444[p]) {
            av_free(ys->yuv444[p]);
            ys->yuv444[p] = NULL;
        }
        ys->yuv444_stride[p] = 0;
    }
    ys->yuv444_w = 0;
    ys->yuv444_h = 0;
    region16_uninit(&ys->yuv_dirty);
    ys->has_yuv420 = 0;
    ys->has_yuv444 = 0;
    ys->active = 0;
    ys->surface_id = 0;
}

static void yuv_surfaces_free_all(XaxaRdpContext* xctx) {
    if (!xctx) return;
    for (int i = 0; i < XAXA_MAX_YUV_SURFS; ++i) {
        if (xctx->yuv_surfs[i].active) {
            yuv_surface_reset(&xctx->yuv_surfs[i]);
        }
    }
}

static XaxaYuvSurface* yuv_surface_find(XaxaRdpContext* xctx, uint16_t surface_id) {
    for (int i = 0; i < XAXA_MAX_YUV_SURFS; ++i) {
        if (xctx->yuv_surfs[i].active && xctx->yuv_surfs[i].surface_id == surface_id) {
            return &xctx->yuv_surfs[i];
        }
    }
    return NULL;
}

static XaxaYuvSurface* yuv_surface_get_or_create(XaxaRdpContext* xctx, uint16_t surface_id) {
    XaxaYuvSurface* existing = yuv_surface_find(xctx, surface_id);
    if (existing) return existing;
    for (int i = 0; i < XAXA_MAX_YUV_SURFS; ++i) {
        if (!xctx->yuv_surfs[i].active) {
            memset(&xctx->yuv_surfs[i], 0, sizeof(xctx->yuv_surfs[i]));
            xctx->yuv_surfs[i].active = 1;
            xctx->yuv_surfs[i].surface_id = surface_id;
            xctx->yuv_surfs[i].dec_main.hw_pix_fmt = AV_PIX_FMT_NONE;
            xctx->yuv_surfs[i].dec_aux.hw_pix_fmt = AV_PIX_FMT_NONE;
            region16_init(&xctx->yuv_surfs[i].yuv_dirty);
            return &xctx->yuv_surfs[i];
        }
    }
    return NULL;
}

static enum AVPixelFormat xaxa_hw_get_format(AVCodecContext* ctx, const enum AVPixelFormat* pix_fmts) {
    const enum AVPixelFormat* wanted = (const enum AVPixelFormat*)ctx->opaque;
    if (wanted && *wanted != AV_PIX_FMT_NONE) {
        for (const enum AVPixelFormat* p = pix_fmts; *p != AV_PIX_FMT_NONE; ++p) {
            if (*p == *wanted) return *p;
        }
    }
    return avcodec_default_get_format(ctx, pix_fmts);
}

static void try_attach_hw_decoder(const AVCodec* codec, AVCodecContext* c, XaxaH264Dec* d) {
    static const enum AVHWDeviceType candidates[] = {
        AV_HWDEVICE_TYPE_VAAPI,
        AV_HWDEVICE_TYPE_CUDA,
        AV_HWDEVICE_TYPE_VDPAU,
#ifdef __APPLE__
        AV_HWDEVICE_TYPE_VIDEOTOOLBOX,
#endif
#ifdef _WIN32
        AV_HWDEVICE_TYPE_D3D11VA,
#endif
    };
    if (d->hw_failed) return;
    for (size_t t = 0; t < sizeof(candidates) / sizeof(candidates[0]); ++t) {
        enum AVHWDeviceType dev_type = candidates[t];
        enum AVPixelFormat hw_fmt = AV_PIX_FMT_NONE;
        for (int i = 0;; ++i) {
            const AVCodecHWConfig* cfg = avcodec_get_hw_config(codec, i);
            if (!cfg) break;
            if ((cfg->methods & AV_CODEC_HW_CONFIG_METHOD_HW_DEVICE_CTX) && cfg->device_type == dev_type) {
                hw_fmt = cfg->pix_fmt;
                break;
            }
        }
        if (hw_fmt == AV_PIX_FMT_NONE) continue;
        AVBufferRef* dev = NULL;
        if (av_hwdevice_ctx_create(&dev, dev_type, NULL, NULL, 0) == 0 && dev) {
            d->hw_dev = dev;
            d->hw_pix_fmt = hw_fmt;
            c->opaque = &d->hw_pix_fmt;
            c->get_format = xaxa_hw_get_format;
            c->hw_device_ctx = av_buffer_ref(dev);
            d->using_hw = 1;
            return;
        }
    }
    d->hw_failed = 1;
}

/* Slice threading keeps 0-frame decode latency (never frame-thread). AVOptions work on any FFmpeg major. */
static void set_low_latency_options(AVCodecContext* c) {
    av_opt_set(c, "flags", "+low_delay", 0);
    av_opt_set(c, "thread_type", "slice", 0);
    av_opt_set_int(c, "threads", 4, 0);
}

static int ensure_h264_decoder(XaxaH264Dec* d, AVPacket** pkt_slot) {
    if (!d->ctx) {
        const AVCodec* codec = avcodec_find_decoder(AV_CODEC_ID_H264);
        if (!codec) return 0;
        AVCodecContext* c = avcodec_alloc_context3(codec);
        if (!c) return 0;
        set_low_latency_options(c);
        /* Hardware decoder fields can only be written safely with the same ABI */
        if (g_av.same_abi) try_attach_hw_decoder(codec, c, d);
        if (avcodec_open2(c, codec, NULL) < 0) {
            avcodec_free_context(&c);
            if (d->hw_dev) av_buffer_unref(&d->hw_dev);
            d->hw_pix_fmt = AV_PIX_FMT_NONE;
            d->using_hw = 0;
            d->hw_failed = 1;
            /* Retry pure software decode cleanly */
            c = avcodec_alloc_context3(codec);
            if (!c) return 0;
            set_low_latency_options(c);
            if (avcodec_open2(c, codec, NULL) < 0) {
                avcodec_free_context(&c);
                return 0;
            }
        }
        d->ctx = c;
    }
    if (!d->hw_frame) {
        d->hw_frame = av_frame_alloc();
        if (!d->hw_frame) return 0;
    }
    if (!d->sw_frame) {
        d->sw_frame = av_frame_alloc();
        if (!d->sw_frame) return 0;
    }
    if (!d->yuv_frame) {
        d->yuv_frame = av_frame_alloc();
        if (!d->yuv_frame) return 0;
    }
    if (!*pkt_slot) {
        *pkt_slot = av_packet_alloc();
        if (!*pkt_slot) return 0;
    }
    return 1;
}

/* Converts an NV12 AVFrame (from VA-API/NVDEC hw transfer) into a YUV420P view in d->yuv_frame. */
static AVFrame* normalize_frame_to_yuv420p(XaxaH264Dec* d, AVFrame* src) {
    if (!src || src->width <= 0 || src->height <= 0 || !src->data[0] || !src->data[1] ||
        src->linesize[0] < src->width) return NULL;
    size_t cw = ((size_t)src->width + 1) / 2;
    size_t ch = ((size_t)src->height + 1) / 2;
    if (src->format == AV_PIX_FMT_YUV420P || src->format == AV_PIX_FMT_YUVJ420P) {
        if (!src->data[2] || src->linesize[1] < (int)cw || src->linesize[2] < (int)cw) return NULL;
        return src;
    }
    if (src->format != AV_PIX_FMT_NV12 || src->linesize[1] < 0 || (size_t)src->linesize[1] < 2 * cw) {
        return NULL;
    }
    if (cw > SIZE_MAX / ch) return NULL;
    size_t c_bytes = cw * ch;
    if (c_bytes == 0) return NULL;
    if (d->nv12_c_cap < c_bytes) {
        uint8_t* nu = (uint8_t*)av_malloc(c_bytes);
        uint8_t* nv = (uint8_t*)av_malloc(c_bytes);
        if (!nu || !nv) {
            if (nu) av_free(nu);
            if (nv) av_free(nv);
            return NULL;
        }
        if (d->nv12_u) av_free(d->nv12_u);
        if (d->nv12_v) av_free(d->nv12_v);
        d->nv12_u = nu;
        d->nv12_v = nv;
        d->nv12_c_cap = c_bytes;
    }
    for (size_t row = 0; row < ch; ++row) {
        const uint8_t* uv = src->data[1] + row * (size_t)src->linesize[1];
        uint8_t* du = d->nv12_u + row * cw;
        uint8_t* dv = d->nv12_v + row * cw;
        for (size_t col = 0; col < cw; ++col) {
            du[col] = uv[col * 2u];
            dv[col] = uv[col * 2u + 1u];
        }
    }
    d->yuv_frame->width = src->width;
    d->yuv_frame->height = src->height;
    d->yuv_frame->format = AV_PIX_FMT_YUV420P;
    d->yuv_frame->data[0] = src->data[0];
    d->yuv_frame->linesize[0] = src->linesize[0];
    d->yuv_frame->data[1] = d->nv12_u;
    d->yuv_frame->linesize[1] = (int)cw;
    d->yuv_frame->data[2] = d->nv12_v;
    d->yuv_frame->linesize[2] = (int)cw;
    return d->yuv_frame;
}

static AVFrame* decode_h264_stream(
    XaxaH264Dec* d,
    AVPacket** pkt_slot,
    const uint8_t* data,
    uint32_t len,
    uint8_t* out_hw_used
) {
    if (!data || len == 0 || len > INT_MAX) return NULL;
    if (!ensure_h264_decoder(d, pkt_slot)) return NULL;

    AVPacket* pkt = *pkt_slot;
    av_packet_unref(pkt);
    if (av_new_packet(pkt, (int)len) < 0) return NULL;
    memcpy(pkt->data, data, len);

    int ret = avcodec_send_packet(d->ctx, pkt);
    av_packet_unref(pkt);
    if (ret < 0) return NULL;

    d->normalized = NULL;
    ret = avcodec_receive_frame(d->ctx, d->hw_frame);
    if (ret < 0) return NULL;

    AVFrame* cpu_frame = d->hw_frame;
    if (d->hw_pix_fmt != AV_PIX_FMT_NONE && d->hw_frame->format == d->hw_pix_fmt) {
        av_frame_unref(d->sw_frame);
        if (av_hwframe_transfer_data(d->sw_frame, d->hw_frame, 0) < 0) {
            return NULL;
        }
        cpu_frame = d->sw_frame;
        if (out_hw_used) *out_hw_used = 1;
    } else if (out_hw_used) {
        *out_hw_used = 0;
    }

    d->normalized = normalize_frame_to_yuv420p(d, cpu_frame);
    return d->normalized;
}

static int ensure_yuv444_planes(XaxaYuvSurface* ys, uint32_t w, uint32_t h) {
    if (w == 0 || h == 0 || w > UINT16_MAX || h > UINT16_MAX) return 0;
    if (ys->yuv444_w == w && ys->yuv444_h == h && ys->yuv444[0]) return 1;

    uint32_t stride = (w + 31u) & ~31u;
    size_t plane_bytes = (size_t)stride * (size_t)h;
    for (int p = 0; p < 3; ++p) {
        if (ys->yuv444[p]) av_free(ys->yuv444[p]);
        ys->yuv444[p] = (uint8_t*)av_mallocz(plane_bytes);
        if (!ys->yuv444[p]) {
            for (int q = 0; q < p; ++q) {
                av_free(ys->yuv444[q]);
                ys->yuv444[q] = NULL;
            }
            ys->yuv444_w = 0;
            ys->yuv444_h = 0;
            return 0;
        }
        ys->yuv444_stride[p] = stride;
    }
    /* Initialize U and V planes to neutral 128 */
    memset(ys->yuv444[1], 128, plane_bytes);
    memset(ys->yuv444[2], 128, plane_bytes);
    ys->yuv444_w = w;
    ys->yuv444_h = h;
    return 1;
}

/* Flushes any pending GDI dirty rects on gsurf (from ClearCodec / CacheToSurface / SolidFill)
 * directly to primary_buffer and WebGL2 BEFORE an immediate GPU YUV or SurfaceToSurface op,
 * preserving strict MS-RDPEGFX command ordering within a frame. */
static int flush_pending_gdi_surface(XaxaRdpContext* xctx, gdiGfxSurface* gsurf) {
    if (!xctx || !gsurf || !gsurf->data || !gsurf->outputMapped || gsurf->windowMapped) return 0;
    if (region16_is_empty(&gsurf->invalidRegion)) return 1;
    rdpGdi* gdi = xctx->context.gdi;
    if (!gdi || !gdi->primary_buffer || gdi->width <= 0 || gdi->height <= 0) {
        return 0;
    }

    UINT32 nrects = 0;
    const RECTANGLE_16* rects = region16_rects(&gsurf->invalidRegion, &nrects);
    if (!rects || nrects == 0) {
        return 0;
    }

    uint32_t max_w = gsurf->mappedWidth < gsurf->width ? gsurf->mappedWidth : gsurf->width;
    uint32_t max_h = gsurf->mappedHeight < gsurf->height ? gsurf->mappedHeight : gsurf->height;
    XaxaRdpDirtyRect batch[64];
    size_t count = 0;

    for (UINT32 i = 0; i < nrects; ++i) {
        uint32_t x0 = rects[i].left;
        uint32_t y0 = rects[i].top;
        uint32_t x1 = rects[i].right;
        uint32_t y1 = rects[i].bottom;
        if (x1 > max_w) x1 = max_w;
        if (y1 > max_h) y1 = max_h;
        if (x1 <= x0 || y1 <= y0) continue;

        uint32_t ox = gsurf->outputOriginX + x0;
        uint32_t oy = gsurf->outputOriginY + y0;
        if (ox >= (uint32_t)gdi->width || oy >= (uint32_t)gdi->height) continue;
        uint32_t w = x1 - x0;
        uint32_t h = y1 - y0;
        if (ox + w > (uint32_t)gdi->width) w = (uint32_t)gdi->width - ox;
        if (oy + h > (uint32_t)gdi->height) h = (uint32_t)gdi->height - oy;
        if (w == 0 || h == 0) continue;

        if (!freerdp_image_copy(
            gdi->primary_buffer,
            gdi->dstFormat,
            gdi->stride,
            ox,
            oy,
            w,
            h,
            gsurf->data,
            gsurf->format,
            gsurf->scanline,
            x0,
            y0,
            &gdi->palette,
            FREERDP_FLIP_NONE
        )) return 0;

        if (xctx->callbacks.on_paint_batch) {
            batch[count].x = (uint16_t)ox;
            batch[count].y = (uint16_t)oy;
            batch[count].w = (uint16_t)w;
            batch[count].h = (uint16_t)h;
            count++;
            if (count == 64) {
                xctx->callbacks.on_paint_batch(
                    xctx->callbacks.userdata,
                    gdi->primary_buffer,
                    gdi->stride,
                    batch,
                    count
                );
                count = 0;
            }
        }
    }

    if (count > 0 && xctx->callbacks.on_paint_batch) {
        xctx->callbacks.on_paint_batch(
            xctx->callbacks.userdata,
            gdi->primary_buffer,
            gdi->stride,
            batch,
            count
        );
    }
    region16_clear(&gsurf->invalidRegion);
    return 1;
}

/* Flushes ALL exact H.264-written pixel rects in ys->yuv_dirty into gsurf->data and clears
 * ys->yuv_dirty. Because only pixels actually written by YUV are copied, non-H264 pixels
 * (ClearCodec / CacheToSurface / SolidFill) in gsurf->data are NEVER overwritten. */
static int flush_yuv_all_to_gsurf(XaxaYuvSurface* ys, gdiGfxSurface* gsurf) {
    if (!ys || region16_is_empty(&ys->yuv_dirty)) return 1;
    if (!gsurf || !gsurf->data || gsurf->scanline < (size_t)gsurf->width * 4) return 0;
    primitives_t* prim = primitives_get();
    if (!prim) return 0;

    UINT32 nrects = 0;
    const RECTANGLE_16* rects = region16_rects(&ys->yuv_dirty, &nrects);
    if (!rects || !nrects) return 0;
    for (UINT32 i = 0; i < nrects; ++i) {
        const RECTANGLE_16 r = rects[i];
        if (r.right > gsurf->width || r.bottom > gsurf->height ||
            r.right <= r.left || r.bottom <= r.top) return 0;
        const BYTE* src[3];
        UINT32 step[3];
        BYTE* dst = gsurf->data + (size_t)r.top * gsurf->scanline + (size_t)r.left * 4;
        prim_size_t roi = { r.right - r.left, r.bottom - r.top };
        if (ys->has_yuv444) {
            if (!prim->YUV444ToRGB_8u_P3AC4R || r.right > ys->yuv444_w ||
                r.bottom > ys->yuv444_h) return 0;
            for (int p = 0; p < 3; ++p) {
                step[p] = ys->yuv444_stride[p];
                if (!ys->yuv444[p] || step[p] < r.right) return 0;
                src[p] = ys->yuv444[p] + (size_t)r.top * step[p] + r.left;
            }
            if (prim->YUV444ToRGB_8u_P3AC4R(src, step, dst, gsurf->scanline, gsurf->format, &roi)
                != PRIMITIVES_SUCCESS) return 0;
        } else {
            const AVFrame* f = ys->dec_main.normalized;
            if (!ys->has_yuv420 || !prim->YUV420ToRGB_8u_P3AC4R || !f ||
                r.right > f->width || r.bottom > f->height ||
                ((r.left | r.top | r.right | r.bottom) & 1u)) return 0;
            for (int p = 0; p < 3; ++p) {
                int shift = p == 0 ? 0 : 1;
                if (!f->data[p] || f->linesize[p] < (r.right >> shift)) return 0;
                step[p] = (UINT32)f->linesize[p];
                src[p] = f->data[p] + (size_t)(r.top >> shift) * step[p] + (r.left >> shift);
            }
            if (prim->YUV420ToRGB_8u_P3AC4R(src, step, dst, gsurf->scanline, gsurf->format, &roi)
                != PRIMITIVES_SUCCESS) return 0;
        }
    }
    region16_clear(&ys->yuv_dirty);
    return 1;
}

static int flush_yuv_rect_to_gsurf(
    XaxaYuvSurface* ys,
    gdiGfxSurface* gsurf,
    uint32_t x0,
    uint32_t y0,
    uint32_t x1,
    uint32_t y1
) {
    if (!ys || region16_is_empty(&ys->yuv_dirty)) return 1;
    if (!gsurf || !gsurf->data) return 0;
    if (x1 > gsurf->width) x1 = gsurf->width;
    if (y1 > gsurf->height) y1 = gsurf->height;
    if (x1 <= x0 || y1 <= y0) return 1;

    RECTANGLE_16 query = { (UINT16)x0, (UINT16)y0, (UINT16)x1, (UINT16)y1 };
    if (!region16_intersects_rect(&ys->yuv_dirty, &query)) return 1;
    return flush_yuv_all_to_gsurf(ys, gsurf);
}

static int mark_meta_dirty(XaxaYuvSurface* ys, const gdiGfxSurface* gsurf, const RDPGFX_H264_METABLOCK* meta) {
    if (!ys || !gsurf) return 1;
    if (meta && meta->numRegionRects > 0 && meta->regionRects) {
        for (uint32_t i = 0; i < meta->numRegionRects; ++i) {
            RECTANGLE_16 r = meta->regionRects[i];
            if (r.right > gsurf->width) r.right = (UINT16)gsurf->width;
            if (r.bottom > gsurf->height) r.bottom = (UINT16)gsurf->height;
            if (r.right > r.left && r.bottom > r.top) {
                if (!region16_union_rect(&ys->yuv_dirty, &ys->yuv_dirty, &r)) return 0;
            }
        }
    } else if (gsurf->width > 0 && gsurf->height > 0) {
        RECTANGLE_16 full = { 0, 0, (UINT16)gsurf->width, (UINT16)gsurf->height };
        return region16_union_rect(&ys->yuv_dirty, &ys->yuv_dirty, &full);
    }
    return 1;
}

/* Emits exact pixel bounds: uses 1.5 B/px YUV420 when all 4 rect coordinates are even, and
 * falls back per-rect to exact 3 B/px YUV444 when any coordinate is odd so we NEVER expand
 * outward by 1px and leak stale pixels across scroll boundaries. */
static void emit_yuv420_exact_rects(
    XaxaRdpContext* xctx,
    const gdiGfxSurface* gsurf,
    const AVFrame* f,
    const XaxaYuvSurface* ys,
    const RDPGFX_H264_METABLOCK* meta
) {
    if (!xctx->callbacks.on_yuv420_rect || !gsurf || !f) return;
    uint32_t max_w = gsurf->mappedWidth < (uint32_t)f->width ? gsurf->mappedWidth : (uint32_t)f->width;
    uint32_t max_h = gsurf->mappedHeight < (uint32_t)f->height ? gsurf->mappedHeight : (uint32_t)f->height;
    if (max_w == 0 || max_h == 0) return;

    RECTANGLE_16 fallback = { 0, 0, (UINT16)max_w, (UINT16)max_h };
    const RECTANGLE_16* rects = (meta && meta->numRegionRects > 0 && meta->regionRects)
                                    ? meta->regionRects
                                    : &fallback;
    uint32_t count = (meta && meta->numRegionRects > 0 && meta->regionRects) ? meta->numRegionRects : 1u;

    for (uint32_t i = 0; i < count; ++i) {
        uint32_t x0 = rects[i].left;
        uint32_t y0 = rects[i].top;
        uint32_t x1 = rects[i].right;
        uint32_t y1 = rects[i].bottom;
        if (x1 > max_w) x1 = max_w;
        if (y1 > max_h) y1 = max_h;
        if (x1 <= x0 || y1 <= y0) continue;

        uint8_t is_even = (uint8_t)(((x0 | y0 | x1 | y1) & 1u) == 0u);
        if (is_even) {
            uint16_t w = (uint16_t)(x1 - x0);
            uint16_t h = (uint16_t)(y1 - y0);
            uint16_t ox = (uint16_t)(gsurf->outputOriginX + x0);
            uint16_t oy = (uint16_t)(gsurf->outputOriginY + y0);
            const uint8_t* yp = f->data[0] + (size_t)y0 * (size_t)f->linesize[0] + x0;
            const uint8_t* up = f->data[1] + (size_t)(y0 >> 1) * (size_t)f->linesize[1] + (x0 >> 1);
            const uint8_t* vp = f->data[2] + (size_t)(y0 >> 1) * (size_t)f->linesize[2] + (x0 >> 1);
            xctx->callbacks.on_yuv420_rect(
                xctx->callbacks.userdata,
                ox,
                oy,
                w,
                h,
                yp,
                (uint32_t)f->linesize[0],
                up,
                (uint32_t)f->linesize[1],
                vp,
                (uint32_t)f->linesize[2]
            );
        } else if (ys && ys->has_yuv444 && ys->yuv444[0] && xctx->callbacks.on_yuv444_rect &&
                   x1 <= ys->yuv444_w && y1 <= ys->yuv444_h) {
            uint16_t w = (uint16_t)(x1 - x0);
            uint16_t h = (uint16_t)(y1 - y0);
            uint16_t ox = (uint16_t)(gsurf->outputOriginX + x0);
            uint16_t oy = (uint16_t)(gsurf->outputOriginY + y0);
            const uint8_t* yp = ys->yuv444[0] + (size_t)y0 * (size_t)ys->yuv444_stride[0] + x0;
            const uint8_t* up = ys->yuv444[1] + (size_t)y0 * (size_t)ys->yuv444_stride[1] + x0;
            const uint8_t* vp = ys->yuv444[2] + (size_t)y0 * (size_t)ys->yuv444_stride[2] + x0;
            xctx->callbacks.on_yuv444_rect(
                xctx->callbacks.userdata,
                ox,
                oy,
                w,
                h,
                yp,
                ys->yuv444_stride[0],
                up,
                ys->yuv444_stride[1],
                vp,
                ys->yuv444_stride[2]
            );
        }
    }
}

/* Whether one of the rectangles in meta covers all of r. */
static int meta_covers(const RDPGFX_H264_METABLOCK* meta, const RECTANGLE_16* r) {
    if (!meta || !meta->regionRects) return 0;
    for (uint32_t i = 0; i < meta->numRegionRects; ++i) {
        const RECTANGLE_16* m = &meta->regionRects[i];
        if (m->left <= r->left && m->top <= r->top && m->right >= r->right && m->bottom >= r->bottom) return 1;
    }
    return 0;
}

/* Rectangles that sent (the rectangles emitted just before from the same planes, or NULL) covers are left out. */
static void emit_yuv444_rects_for_surface(
    XaxaRdpContext* xctx,
    const gdiGfxSurface* gsurf,
    const XaxaYuvSurface* ys,
    const RDPGFX_H264_METABLOCK* meta,
    const RDPGFX_H264_METABLOCK* sent
) {
    if (!xctx->callbacks.on_yuv444_rect || !gsurf || !ys || !ys->yuv444[0]) return;
    uint32_t max_w = gsurf->mappedWidth < ys->yuv444_w ? gsurf->mappedWidth : ys->yuv444_w;
    uint32_t max_h = gsurf->mappedHeight < ys->yuv444_h ? gsurf->mappedHeight : ys->yuv444_h;
    if (max_w == 0 || max_h == 0) return;

    RECTANGLE_16 fallback = { 0, 0, (UINT16)max_w, (UINT16)max_h };
    const RECTANGLE_16* rects = (meta && meta->numRegionRects > 0 && meta->regionRects)
                                    ? meta->regionRects
                                    : &fallback;
    uint32_t count = (meta && meta->numRegionRects > 0 && meta->regionRects) ? meta->numRegionRects : 1u;

    for (uint32_t i = 0; i < count; ++i) {
        uint32_t x0 = rects[i].left;
        uint32_t y0 = rects[i].top;
        uint32_t x1 = rects[i].right;
        uint32_t y1 = rects[i].bottom;
        if (x1 > max_w) x1 = max_w;
        if (y1 > max_h) y1 = max_h;
        if (x1 <= x0 || y1 <= y0 || meta_covers(sent, &rects[i])) continue;

        uint16_t w = (uint16_t)(x1 - x0);
        uint16_t h = (uint16_t)(y1 - y0);
        uint16_t ox = (uint16_t)(gsurf->outputOriginX + x0);
        uint16_t oy = (uint16_t)(gsurf->outputOriginY + y0);
        const uint8_t* yp = ys->yuv444[0] + (size_t)y0 * (size_t)ys->yuv444_stride[0] + x0;
        const uint8_t* up = ys->yuv444[1] + (size_t)y0 * (size_t)ys->yuv444_stride[1] + x0;
        const uint8_t* vp = ys->yuv444[2] + (size_t)y0 * (size_t)ys->yuv444_stride[2] + x0;
        xctx->callbacks.on_yuv444_rect(
            xctx->callbacks.userdata,
            ox,
            oy,
            w,
            h,
            yp,
            ys->yuv444_stride[0],
            up,
            ys->yuv444_stride[1],
            vp,
            ys->yuv444_stride[2]
        );
    }
}

static int combine_avc444_rects(
    primitives_t* prim,
    avc444_frame_type ftype,
    const AVFrame* f,
    XaxaYuvSurface* ys,
    const RDPGFX_H264_METABLOCK* meta
) {
    if (!prim || !prim->YUV420CombineToYUV444 || !f || !ys || !ys->yuv444[0]) return 0;
    const BYTE* pSrc[3] = { f->data[0], f->data[1], f->data[2] };
    const UINT32 srcStep[3] = { (UINT32)f->linesize[0], (UINT32)f->linesize[1], (UINT32)f->linesize[2] };
    BYTE* pDst[3] = { ys->yuv444[0], ys->yuv444[1], ys->yuv444[2] };
    const UINT32 dstStep[3] = { ys->yuv444_stride[0], ys->yuv444_stride[1], ys->yuv444_stride[2] };

    uint32_t max_w = (uint32_t)f->width < ys->yuv444_w ? (uint32_t)f->width : ys->yuv444_w;
    uint32_t max_h = (uint32_t)f->height < ys->yuv444_h ? (uint32_t)f->height : ys->yuv444_h;
    if (max_w == 0 || max_h == 0) return 0;

    RECTANGLE_16 fallback = { 0, 0, (UINT16)max_w, (UINT16)max_h };
    const RECTANGLE_16* rects = (meta && meta->numRegionRects > 0 && meta->regionRects)
                                    ? meta->regionRects
                                    : &fallback;
    uint32_t count = (meta && meta->numRegionRects > 0 && meta->regionRects) ? meta->numRegionRects : 1u;

    for (uint32_t i = 0; i < count; ++i) {
        RECTANGLE_16 roi = rects[i];
        if (roi.right > max_w || roi.bottom > max_h) return 0;
        if (roi.right <= roi.left || roi.bottom <= roi.top) continue;
        if (prim->YUV420CombineToYUV444(ftype, pSrc, srcStep, max_w, max_h, pDst, dstStep, &roi) != PRIMITIVES_SUCCESS) return 0;
    }
    return 1;
}

static UINT xaxa_gfx_surface_command(
    RdpgfxClientContext* gfx,
    const RDPGFX_SURFACE_COMMAND* cmd
) {
    if (!gfx || !cmd) return CHANNEL_RC_OK;
    rdpGdi* gdi = (rdpGdi*)gfx->custom;
    if (!gdi || !gdi->context) return CHANNEL_RC_OK;
    XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;
    if (xctx->magic != XAXA_CTX_MAGIC) return CHANNEL_RC_OK;

    xctx->stats_wire_bytes += (uint64_t)cmd->length;

    if (cmd->extra &&
        xctx->callbacks.on_yuv420_rect &&
        xctx->callbacks.on_yuv444_rect &&
        (cmd->codecId == RDPGFX_CODECID_AVC420 ||
         cmd->codecId == RDPGFX_CODECID_AVC444 ||
         cmd->codecId == RDPGFX_CODECID_AVC444v2)) {
        gdiGfxSurface* gsurf = (gdiGfxSurface*)gfx->GetSurfaceData(gfx, (UINT16)cmd->surfaceId);
        if (gsurf && gsurf->outputMapped && !gsurf->windowMapped) {
            XaxaYuvSurface* ys = yuv_surface_get_or_create(xctx, (uint16_t)cmd->surfaceId);
            if (ys) {
                uint8_t hw_used = 0;
                if (cmd->codecId == RDPGFX_CODECID_AVC420) {
                    const RDPGFX_AVC420_BITMAP_STREAM* bs =
                        (const RDPGFX_AVC420_BITMAP_STREAM*)cmd->extra;
                    copy_cstr(xctx->stats_codec, sizeof(xctx->stats_codec), "AVC420");
                    uint8_t has_odd = 0;
                    if (bs->meta.numRegionRects > 0 && bs->meta.regionRects) {
                        for (uint32_t i = 0; i < bs->meta.numRegionRects; ++i) {
                            const RECTANGLE_16* r = &bs->meta.regionRects[i];
                            if (((r->left | r->top | r->right | r->bottom) & 1u) != 0u) {
                                has_odd = 1;
                                break;
                            }
                        }
                    } else if (((gsurf->mappedWidth | gsurf->mappedHeight) & 1u) != 0u) {
                        has_odd = 1;
                    }
                    if (ys->has_yuv444 != has_odd && !flush_yuv_all_to_gsurf(ys, gsurf))
                        return ERROR_INTERNAL_ERROR;
                    AVFrame* fm = decode_h264_stream(&ys->dec_main, &ys->pkt, bs->data, bs->length, &hw_used);
                    if (fm) {
                        xctx->stats_hw_decode = hw_used;
                        ys->has_yuv420 = 1;
                        if (has_odd) {
                            if (!ensure_yuv444_planes(ys, (uint32_t)fm->width, (uint32_t)fm->height)) return ERROR_INTERNAL_ERROR;
                            if (!combine_avc444_rects(primitives_get(), AVC444_LUMA, fm, ys, &bs->meta)) return ERROR_INTERNAL_ERROR;
                            ys->has_yuv444 = 1;
                        } else {
                            ys->has_yuv444 = 0;
                        }
                        if (!flush_pending_gdi_surface(xctx, gsurf)) return ERROR_INTERNAL_ERROR;
                        if (!mark_meta_dirty(ys, gsurf, &bs->meta)) return ERROR_INTERNAL_ERROR;
                        emit_yuv420_exact_rects(xctx, gsurf, fm, ys, &bs->meta);
                        return CHANNEL_RC_OK;
                    }
                } else {
                    const RDPGFX_AVC444_BITMAP_STREAM* bs =
                        (const RDPGFX_AVC444_BITMAP_STREAM*)cmd->extra;
                    primitives_t* prim = primitives_get();
                    avc444_frame_type chroma_type =
                        (cmd->codecId == RDPGFX_CODECID_AVC444v2) ? AVC444_CHROMAv2 : AVC444_CHROMAv1;
                    copy_cstr(
                        xctx->stats_codec,
                        sizeof(xctx->stats_codec),
                        (cmd->codecId == RDPGFX_CODECID_AVC444v2) ? "AVC444v2" : "AVC444"
                    );
                    AVFrame* fm = NULL;
                    AVFrame* fa = NULL;

                    if (!ys->has_yuv444 && !flush_yuv_all_to_gsurf(ys, gsurf)) return ERROR_INTERNAL_ERROR;
                    if (bs->LC == 0 || bs->LC == 1) {
                        fm = decode_h264_stream(
                            &ys->dec_main,
                            &ys->pkt,
                            bs->bitstream[0].data,
                            bs->bitstream[0].length,
                            &hw_used
                        );
                        if (fm) {
                            xctx->stats_hw_decode = hw_used;
                            ys->has_yuv420 = 1;
                            if (!ensure_yuv444_planes(ys, (uint32_t)fm->width, (uint32_t)fm->height)) return ERROR_INTERNAL_ERROR;
                            if (!combine_avc444_rects(prim, AVC444_LUMA, fm, ys, &bs->bitstream[0].meta)) return ERROR_INTERNAL_ERROR;
                            ys->has_yuv444 = 1;
                        }
                    }

                    if (bs->LC == 0 || bs->LC == 2) {
                        const RDPGFX_AVC420_BITMAP_STREAM* aux =
                            (bs->LC == 0) ? &bs->bitstream[1] : &bs->bitstream[0];
                        uint8_t aux_hw = 0;
                        fa = decode_h264_stream(
                            &ys->dec_aux,
                            &ys->pkt,
                            aux->data,
                            aux->length,
                            &aux_hw
                        );
                        if (fa && ys->yuv444[0]) {
                            if (!combine_avc444_rects(prim, chroma_type, fa, ys, &aux->meta)) return ERROR_INTERNAL_ERROR;
                            ys->has_yuv444 = 1;
                        }
                    }

                    if (bs->LC == 1 && fm) {
                        /* Pure motion / video frame: send 1.5 B/px YUV420 for even rects, exact YUV444 for odd rects. */
                        if (!flush_pending_gdi_surface(xctx, gsurf)) return ERROR_INTERNAL_ERROR;
                        if (!mark_meta_dirty(ys, gsurf, &bs->bitstream[0].meta)) return ERROR_INTERNAL_ERROR;
                        emit_yuv420_exact_rects(xctx, gsurf, fm, ys, &bs->bitstream[0].meta);
                        return CHANNEL_RC_OK;
                    }
                    if (bs->LC == 0 && fm && fa && ys->has_yuv444) {
                        /* Crisp 4:4:4 frame: send 3 B/px YUV444 directly to GPU! */
                        if (!flush_pending_gdi_surface(xctx, gsurf)) return ERROR_INTERNAL_ERROR;
                        if (!mark_meta_dirty(ys, gsurf, &bs->bitstream[0].meta)) return ERROR_INTERNAL_ERROR;
                        emit_yuv444_rects_for_surface(xctx, gsurf, ys, &bs->bitstream[0].meta, NULL);
                        if (bs->bitstream[1].meta.numRegionRects > 0) {
                            if (!mark_meta_dirty(ys, gsurf, &bs->bitstream[1].meta)) return ERROR_INTERNAL_ERROR;
                            emit_yuv444_rects_for_surface(xctx, gsurf, ys, &bs->bitstream[1].meta, &bs->bitstream[0].meta);
                        }
                        return CHANNEL_RC_OK;
                    }
                    if (bs->LC == 2 && fa && ys->has_yuv444) {
                        /* Chroma refinement pass: sharpen text to 4:4:4 on GPU! */
                        if (!flush_pending_gdi_surface(xctx, gsurf)) return ERROR_INTERNAL_ERROR;
                        if (!mark_meta_dirty(ys, gsurf, &bs->bitstream[0].meta)) return ERROR_INTERNAL_ERROR;
                        emit_yuv444_rects_for_surface(xctx, gsurf, ys, &bs->bitstream[0].meta, NULL);
                        return CHANNEL_RC_OK;
                    }
                }
            }
        }
    }

    /* Non-H264 codec (ClearCodec / RFX / Uncompressed): flush any overlapping YUV tiles into
     * gsurf->data before GDI draws on top, so gsurf->data stays pixel-exact for SurfaceToCache. */
    {
        XaxaYuvSurface* ys = yuv_surface_find(xctx, (uint16_t)cmd->surfaceId);
        gdiGfxSurface* gsurf = (gdiGfxSurface*)gfx->GetSurfaceData(gfx, (UINT16)cmd->surfaceId);
        if (ys && gsurf) {
            if (!flush_yuv_rect_to_gsurf(ys, gsurf, cmd->left, cmd->top, cmd->right, cmd->bottom)) return ERROR_INTERNAL_ERROR;
        }
    }

    if (xctx->stats_codec[0] == '\0') {
        copy_cstr(xctx->stats_codec, sizeof(xctx->stats_codec), "GFX");
    }
    if (xctx->orig_gfx_surface_command) {
        return xctx->orig_gfx_surface_command(gfx, cmd);
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_gfx_end_frame(
    RdpgfxClientContext* gfx,
    const RDPGFX_END_FRAME_PDU* endFrame
) {
    if (gfx && gfx->custom) {
        rdpGdi* gdi = (rdpGdi*)gfx->custom;
        if (gdi && gdi->context) {
            XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;
            if (xctx->magic == XAXA_CTX_MAGIC) {
                xctx->stats_frames += 1u;
                maybe_emit_stats(xctx);
                if (xctx->orig_gfx_end_frame) {
                    return xctx->orig_gfx_end_frame(gfx, endFrame);
                }
            }
        }
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_gfx_surface_to_surface(
    RdpgfxClientContext* gfx,
    const RDPGFX_SURFACE_TO_SURFACE_PDU* s2s
) {
    if (!gfx || !s2s) return CHANNEL_RC_OK;
    rdpGdi* gdi = (rdpGdi*)gfx->custom;
    if (!gdi || !gdi->context) return CHANNEL_RC_OK;
    XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;

    if (xctx->magic == XAXA_CTX_MAGIC &&
        s2s->surfaceIdSrc == s2s->surfaceIdDest &&
        s2s->destPtsCount == 1 &&
        s2s->destPts) {
        XaxaYuvSurface* ys = yuv_surface_find(xctx, s2s->surfaceIdSrc);
        gdiGfxSurface* gsurf = (gdiGfxSurface*)gfx->GetSurfaceData(gfx, s2s->surfaceIdSrc);
        if (ys && (ys->has_yuv420 || ys->has_yuv444) && gsurf && gsurf->outputMapped && !gsurf->windowMapped) {
            uint32_t sx = s2s->rectSrc.left;
            uint32_t sy = s2s->rectSrc.top;
            uint32_t w = (s2s->rectSrc.right > s2s->rectSrc.left)
                             ? (uint32_t)(s2s->rectSrc.right - s2s->rectSrc.left)
                             : 0u;
            uint32_t h = (s2s->rectSrc.bottom > s2s->rectSrc.top)
                             ? (uint32_t)(s2s->rectSrc.bottom - s2s->rectSrc.top)
                             : 0u;
            uint32_t dx = s2s->destPts[0].x;
            uint32_t dy = s2s->destPts[0].y;
            if (w > 0 && h > 0) {
                /* Flush any deferred GDI rects (ClearCodec/CacheToSurface/SolidFill) to GPU
                 * BEFORE scrolling the GPU texture, preserving exact command order. */
                if (!flush_pending_gdi_surface(xctx, gsurf)) return ERROR_INTERNAL_ERROR;
                /* Keep gsurf->data synchronized for any future SurfaceToCache on the scrolled region. */
                if (!flush_yuv_rect_to_gsurf(ys, gsurf, sx, sy, sx + w, sy + h)) return ERROR_INTERNAL_ERROR;
                if (!flush_yuv_rect_to_gsurf(ys, gsurf, dx, dy, dx + w, dy + h)) return ERROR_INTERNAL_ERROR;
                if (gsurf->data &&
                    sx + w <= gsurf->width && sy + h <= gsurf->height &&
                    dx + w <= gsurf->width && dy + h <= gsurf->height) {
                    int reverse = (dy > sy);
                    size_t row_bytes = (size_t)w * 4u;
                    for (uint32_t row = 0; row < h; ++row) {
                        uint32_t r = reverse ? (h - 1u - row) : row;
                        memmove(
                            gsurf->data + (size_t)(dy + r) * gsurf->scanline + (size_t)dx * 4u,
                            gsurf->data + (size_t)(sy + r) * gsurf->scanline + (size_t)sx * 4u,
                            row_bytes
                        );
                    }
                }
                if (ys->has_yuv444 && ys->yuv444[0] &&
                    sx + w <= ys->yuv444_w && sy + h <= ys->yuv444_h &&
                    dx + w <= ys->yuv444_w && dy + h <= ys->yuv444_h) {
                    int reverse = (dy > sy);
                    for (int p = 0; p < 3; ++p) {
                        uint32_t st = ys->yuv444_stride[p];
                        for (uint32_t row = 0; row < h; ++row) {
                            uint32_t r = reverse ? (h - 1u - row) : row;
                            memmove(
                                ys->yuv444[p] + (size_t)(dy + r) * st + dx,
                                ys->yuv444[p] + (size_t)(sy + r) * st + sx,
                                w
                            );
                        }
                    }
                }
                if (xctx->callbacks.on_copy_rect) {
                    xctx->callbacks.on_copy_rect(
                        xctx->callbacks.userdata,
                        (uint16_t)(gsurf->outputOriginX + dx),
                        (uint16_t)(gsurf->outputOriginY + dy),
                        (uint16_t)w,
                        (uint16_t)h,
                        (uint16_t)(gsurf->outputOriginX + sx),
                        (uint16_t)(gsurf->outputOriginY + sy)
                    );
                }
            }
            return CHANNEL_RC_OK;
        }
    }

    if (xctx->magic == XAXA_CTX_MAGIC) {
        XaxaYuvSurface* ys_src = yuv_surface_find(xctx, s2s->surfaceIdSrc);
        gdiGfxSurface* gsurf_src = (gdiGfxSurface*)gfx->GetSurfaceData(gfx, s2s->surfaceIdSrc);
        if (ys_src && gsurf_src) {
            if (!flush_yuv_rect_to_gsurf(ys_src, gsurf_src, s2s->rectSrc.left, s2s->rectSrc.top, s2s->rectSrc.right, s2s->rectSrc.bottom)) return ERROR_INTERNAL_ERROR;
        }
        XaxaYuvSurface* ys_dst = yuv_surface_find(xctx, s2s->surfaceIdDest);
        gdiGfxSurface* gsurf_dst = (gdiGfxSurface*)gfx->GetSurfaceData(gfx, s2s->surfaceIdDest);
        if (ys_dst && gsurf_dst && s2s->destPts) {
            uint32_t w = (s2s->rectSrc.right > s2s->rectSrc.left)
                             ? (uint32_t)(s2s->rectSrc.right - s2s->rectSrc.left)
                             : 0u;
            uint32_t h = (s2s->rectSrc.bottom > s2s->rectSrc.top)
                             ? (uint32_t)(s2s->rectSrc.bottom - s2s->rectSrc.top)
                             : 0u;
            for (UINT16 i = 0; i < s2s->destPtsCount && w > 0 && h > 0; ++i) {
                uint32_t dx = s2s->destPts[i].x;
                uint32_t dy = s2s->destPts[i].y;
                if (!flush_yuv_rect_to_gsurf(ys_dst, gsurf_dst, dx, dy, dx + w, dy + h)) return ERROR_INTERNAL_ERROR;
            }
        }
    }

    if (xctx->orig_gfx_surface_to_surface) {
        return xctx->orig_gfx_surface_to_surface(gfx, s2s);
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_gfx_surface_to_cache(
    RdpgfxClientContext* gfx,
    const RDPGFX_SURFACE_TO_CACHE_PDU* s2c
) {
    if (!gfx || !s2c) return CHANNEL_RC_OK;
    rdpGdi* gdi = (rdpGdi*)gfx->custom;
    if (gdi && gdi->context) {
        XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;
        if (xctx->magic == XAXA_CTX_MAGIC) {
            XaxaYuvSurface* ys = yuv_surface_find(xctx, s2c->surfaceId);
            gdiGfxSurface* gsurf = (gdiGfxSurface*)gfx->GetSurfaceData(gfx, s2c->surfaceId);
            if (ys && gsurf) {
                if (!flush_yuv_rect_to_gsurf(ys, gsurf, s2c->rectSrc.left, s2c->rectSrc.top, s2c->rectSrc.right, s2c->rectSrc.bottom)) return ERROR_INTERNAL_ERROR;
            }
            if (xctx->orig_gfx_surface_to_cache) {
                return xctx->orig_gfx_surface_to_cache(gfx, s2c);
            }
        }
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_gfx_cache_to_surface(
    RdpgfxClientContext* gfx,
    const RDPGFX_CACHE_TO_SURFACE_PDU* c2s
) {
    if (!gfx || !c2s) return CHANNEL_RC_OK;
    rdpGdi* gdi = (rdpGdi*)gfx->custom;
    if (gdi && gdi->context) {
        XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;
        if (xctx->magic == XAXA_CTX_MAGIC) {
            XaxaYuvSurface* ys = yuv_surface_find(xctx, c2s->surfaceId);
            gdiGfxSurface* gsurf = (gdiGfxSurface*)gfx->GetSurfaceData(gfx, c2s->surfaceId);
            gdiGfxCacheEntry* entry = (gdiGfxCacheEntry*)gfx->GetCacheSlotData(gfx, c2s->cacheSlot);
            if (ys && gsurf && entry && c2s->destPts) {
                for (UINT16 i = 0; i < c2s->destPtsCount; ++i) {
                    uint32_t dx = c2s->destPts[i].x;
                    uint32_t dy = c2s->destPts[i].y;
                    if (!flush_yuv_rect_to_gsurf(ys, gsurf, dx, dy, dx + entry->width, dy + entry->height)) return ERROR_INTERNAL_ERROR;
                }
            }
            if (xctx->orig_gfx_cache_to_surface) {
                return xctx->orig_gfx_cache_to_surface(gfx, c2s);
            }
        }
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_gfx_solid_fill(
    RdpgfxClientContext* gfx,
    const RDPGFX_SOLID_FILL_PDU* sf
) {
    if (!gfx || !sf) return CHANNEL_RC_OK;
    rdpGdi* gdi = (rdpGdi*)gfx->custom;
    if (gdi && gdi->context) {
        XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;
        if (xctx->magic == XAXA_CTX_MAGIC) {
            XaxaYuvSurface* ys = yuv_surface_find(xctx, sf->surfaceId);
            gdiGfxSurface* gsurf = (gdiGfxSurface*)gfx->GetSurfaceData(gfx, sf->surfaceId);
            if (ys && gsurf && sf->fillRects) {
                for (UINT16 i = 0; i < sf->fillRectCount; ++i) {
                    if (!flush_yuv_rect_to_gsurf(ys, gsurf, sf->fillRects[i].left, sf->fillRects[i].top, sf->fillRects[i].right, sf->fillRects[i].bottom)) return ERROR_INTERNAL_ERROR;
                }
            }
            if (xctx->orig_gfx_solid_fill) {
                return xctx->orig_gfx_solid_fill(gfx, sf);
            }
        }
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_gfx_delete_surface(
    RdpgfxClientContext* gfx,
    const RDPGFX_DELETE_SURFACE_PDU* del
) {
    if (!gfx || !del) return CHANNEL_RC_OK;
    rdpGdi* gdi = (rdpGdi*)gfx->custom;
    if (gdi && gdi->context) {
        XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;
        if (xctx->magic == XAXA_CTX_MAGIC) {
            XaxaYuvSurface* ys = yuv_surface_find(xctx, del->surfaceId);
            if (ys) yuv_surface_reset(ys);
            if (xctx->orig_gfx_delete_surface) {
                return xctx->orig_gfx_delete_surface(gfx, del);
            }
        }
    }
    return CHANNEL_RC_OK;
}

static UINT xaxa_gfx_reset_graphics(
    RdpgfxClientContext* gfx,
    const RDPGFX_RESET_GRAPHICS_PDU* reset
) {
    if (!gfx || !reset) return CHANNEL_RC_OK;
    rdpGdi* gdi = (rdpGdi*)gfx->custom;
    if (gdi && gdi->context) {
        XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;
        if (xctx->magic == XAXA_CTX_MAGIC) {
            yuv_surfaces_free_all(xctx);
            if (xctx->orig_gfx_reset_graphics) {
                return xctx->orig_gfx_reset_graphics(gfx, reset);
            }
        }
    }
    return CHANNEL_RC_OK;
}

/* The hooks above run on the dynamic channel thread; sync_yuv_surfaces_to_gdi on the session thread. */
#define XAXA_LOCKED_GFX_HOOK(hook, pdu_type)                                        \
    static UINT hook##_locked(RdpgfxClientContext* gfx, const pdu_type* pdu) {       \
        rdpGdi* gdi = gfx ? (rdpGdi*)gfx->custom : NULL;                             \
        if (!gdi || !gdi->context) return CHANNEL_RC_OK;                             \
        XaxaRdpContext* xctx = (XaxaRdpContext*)gdi->context;                        \
        EnterCriticalSection(&xctx->gfx_lock);                                       \
        UINT rc = hook(gfx, pdu);                                                    \
        LeaveCriticalSection(&xctx->gfx_lock);                                       \
        return rc;                                                                   \
    }
XAXA_LOCKED_GFX_HOOK(xaxa_gfx_surface_command, RDPGFX_SURFACE_COMMAND)
XAXA_LOCKED_GFX_HOOK(xaxa_gfx_delete_surface, RDPGFX_DELETE_SURFACE_PDU)
XAXA_LOCKED_GFX_HOOK(xaxa_gfx_reset_graphics, RDPGFX_RESET_GRAPHICS_PDU)
XAXA_LOCKED_GFX_HOOK(xaxa_gfx_surface_to_surface, RDPGFX_SURFACE_TO_SURFACE_PDU)
XAXA_LOCKED_GFX_HOOK(xaxa_gfx_surface_to_cache, RDPGFX_SURFACE_TO_CACHE_PDU)
XAXA_LOCKED_GFX_HOOK(xaxa_gfx_cache_to_surface, RDPGFX_CACHE_TO_SURFACE_PDU)
XAXA_LOCKED_GFX_HOOK(xaxa_gfx_solid_fill, RDPGFX_SOLID_FILL_PDU)

/* Converts pending YUV-dirty rects into gsurf->data and blits gsurf->data into
 * gdi->primary_buffer ONLY on rare RepaintFull (tab attach / pop-out) or MP4 Snapshot ticks,
 * preserving ClearCodec / CacheToSurface / SolidFill pixels cleanly. */
static int sync_yuv_surfaces_to_gdi(XaxaRdpContext* xctx) {
    if (!xctx || !xctx->gfx || !xctx->context.gdi || !xctx->context.gdi->primary_buffer) return 1;
    rdpGdi* gdi = xctx->context.gdi;
    if (gdi->width <= 0 || gdi->height <= 0) return 1;

    for (int i = 0; i < XAXA_MAX_YUV_SURFS; ++i) {
        XaxaYuvSurface* ys = &xctx->yuv_surfs[i];
        if (!ys->active || (!ys->has_yuv444 && !ys->has_yuv420)) continue;
        gdiGfxSurface* gsurf = (gdiGfxSurface*)xctx->gfx->GetSurfaceData(xctx->gfx, ys->surface_id);
        if (!gsurf || !gsurf->data || !gsurf->outputMapped || gsurf->windowMapped) continue;

        if (!flush_yuv_all_to_gsurf(ys, gsurf)) return 0;

        uint32_t ox = gsurf->outputOriginX;
        uint32_t oy = gsurf->outputOriginY;
        if (ox >= (uint32_t)gdi->width || oy >= (uint32_t)gdi->height) continue;
        uint32_t max_w = (uint32_t)gdi->width - ox;
        uint32_t max_h = (uint32_t)gdi->height - oy;
        uint32_t w = gsurf->mappedWidth < max_w ? gsurf->mappedWidth : max_w;
        uint32_t h = gsurf->mappedHeight < max_h ? gsurf->mappedHeight : max_h;
        if (w > gsurf->width) w = gsurf->width;
        if (h > gsurf->height) h = gsurf->height;
        if (w == 0 || h == 0) continue;

        if (!freerdp_image_copy(
            gdi->primary_buffer,
            gdi->dstFormat,
            gdi->stride,
            ox,
            oy,
            w,
            h,
            gsurf->data,
            gsurf->format,
            gsurf->scanline,
            0,
            0,
            &gdi->palette,
            FREERDP_FLIP_NONE
        )) return 0;
    }
    return 1;
}
#endif

/* ---------- PubSub Channel Connected / Disconnected ---------- */

static void xaxa_on_channel_connected(void* context, const ChannelConnectedEventArgs* e) {
    if (!context || !e || !e->name) return;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    rdpContext* rctx = &xctx->context;

    if (strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME) == 0) {
        if (rctx->gdi && e->pInterface) {
            RdpgfxClientContext* gfx = (RdpgfxClientContext*)e->pInterface;
            if (gdi_graphics_pipeline_init(rctx->gdi, gfx)) {
                xctx->gfx_gdi_active = 1;
#ifdef XAXA_HAS_AVCODEC
                /* Opt-in only: without the hooks (or libavcodec) FreeRDP's gdi decodes H.264 and composes
                 * every surface itself (RGB path), which avoids stale pixels after fast scrolling. */
                if (xctx->gpu_video && xaxa_av_load()) {
                xctx->gfx = gfx;
                xctx->orig_gfx_surface_command = gfx->SurfaceCommand;
                xctx->orig_gfx_delete_surface = gfx->DeleteSurface;
                xctx->orig_gfx_reset_graphics = gfx->ResetGraphics;
                xctx->orig_gfx_surface_to_surface = gfx->SurfaceToSurface;
                xctx->orig_gfx_surface_to_cache = gfx->SurfaceToCache;
                xctx->orig_gfx_cache_to_surface = gfx->CacheToSurface;
                xctx->orig_gfx_solid_fill = gfx->SolidFill;
                xctx->orig_gfx_end_frame = gfx->EndFrame;
                gfx->SurfaceCommand = xaxa_gfx_surface_command_locked;
                gfx->DeleteSurface = xaxa_gfx_delete_surface_locked;
                gfx->ResetGraphics = xaxa_gfx_reset_graphics_locked;
                gfx->SurfaceToSurface = xaxa_gfx_surface_to_surface_locked;
                gfx->SurfaceToCache = xaxa_gfx_surface_to_cache_locked;
                gfx->CacheToSurface = xaxa_gfx_cache_to_surface_locked;
                gfx->SolidFill = xaxa_gfx_solid_fill_locked;
                gfx->EndFrame = xaxa_gfx_end_frame;
                }
#endif
            }
        }
    } else if (strcmp(e->name, DISP_DVC_CHANNEL_NAME) == 0) {
        DispClientContext* disp = (DispClientContext*)e->pInterface;
        if (disp) {
            disp->custom = xctx;
            disp->DisplayControlCaps = xaxa_disp_caps;
            xctx->disp = disp;
        }
    } else if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0) {
        CliprdrClientContext* clip = (CliprdrClientContext*)e->pInterface;
        if (clip) {
            clip->custom = xctx;
            clip->ServerCapabilities = xaxa_clip_server_caps;
            clip->MonitorReady = xaxa_clip_monitor_ready;
            clip->ServerFormatList = xaxa_clip_server_format_list;
            clip->ServerFormatListResponse = xaxa_clip_server_format_list_response;
            clip->ServerFormatDataRequest = xaxa_clip_server_format_data_request;
            clip->ServerFormatDataResponse = xaxa_clip_server_format_data_response;
            xctx->cliprdr = clip;
        }
    }
}

static void xaxa_on_channel_disconnected(void* context, const ChannelDisconnectedEventArgs* e) {
    if (!context || !e || !e->name) return;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    rdpContext* rctx = &xctx->context;

    if (strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME) == 0) {
        xctx->gfx_gdi_active = 0;
#ifdef XAXA_HAS_AVCODEC
        EnterCriticalSection(&xctx->gfx_lock);
        yuv_surfaces_free_all(xctx);
        xctx->gfx = NULL;
        LeaveCriticalSection(&xctx->gfx_lock);
        xctx->orig_gfx_surface_command = NULL;
        xctx->orig_gfx_delete_surface = NULL;
        xctx->orig_gfx_reset_graphics = NULL;
        xctx->orig_gfx_surface_to_surface = NULL;
        xctx->orig_gfx_surface_to_cache = NULL;
        xctx->orig_gfx_cache_to_surface = NULL;
        xctx->orig_gfx_solid_fill = NULL;
        xctx->orig_gfx_end_frame = NULL;
#endif
        if (rctx->gdi && e->pInterface) {
            gdi_graphics_pipeline_uninit(rctx->gdi, (RdpgfxClientContext*)e->pInterface);
        }
    } else if (strcmp(e->name, DISP_DVC_CHANNEL_NAME) == 0) {
        if (xctx->disp == (DispClientContext*)e->pInterface) {
            xctx->disp = NULL;
            xctx->disp_ready = 0;
            notify_capabilities(xctx);
        }
    } else if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0) {
        if (xctx->cliprdr == (CliprdrClientContext*)e->pInterface) {
            EnterCriticalSection(&xctx->clip_lock);
            xctx->clip_inflight = 0;
            xctx->queued_clip_fmt = 0;
            xctx->cliprdr = NULL;
            xctx->clip_ready = 0;
            LeaveCriticalSection(&xctx->clip_lock);
            notify_capabilities(xctx);
        }
    }
}

/* ---------- Certificate Verification (Matches Xaxa TOFU Pin) ---------- */

static DWORD verify_cert_common(freerdp* instance, const char* fingerprint, DWORD flags) {
    if (!instance || !instance->context) return 0;
    XaxaRdpContext* xctx = (XaxaRdpContext*)instance->context;

    /* The pin belongs to the target host: a gateway certificate must never be compared with it or
     * stored under it. shortcut: untrusted gateway certificates are refused, add a gateway pin if
     * private-CA gateways need TOFU. */
    if (flags & VERIFY_CERT_FLAG_GATEWAY) {
        xctx->gateway_cert_rejected = 1;
        return 0;
    }

    char norm[128];
    normalize_sha256_fp(fingerprint, norm, sizeof(norm));

    if (xctx->pinned_cert_fp && xctx->pinned_cert_fp[0] != '\0') {
        char pinned_norm[128];
        normalize_sha256_fp(xctx->pinned_cert_fp, pinned_norm, sizeof(pinned_norm));
        if (strcmp(norm, pinned_norm) == 0) {
            /* Accept for this session only (do not mutate ~/.config/freerdp/server). */
            return 2;
        }
        xctx->cert_is_changed = 1;
    } else {
        xctx->cert_is_changed = 0;
    }

    xctx->cert_rejected = 1;
    copy_cstr(xctx->cert_fp, sizeof(xctx->cert_fp), norm);
    return 0;
}

static DWORD xaxa_verify_cert_ex(
    freerdp* instance,
    const char* host,
    UINT16 port,
    const char* common_name,
    const char* subject,
    const char* issuer,
    const char* fingerprint,
    DWORD flags
) {
    (void)host;
    (void)port;
    (void)common_name;
    (void)subject;
    (void)issuer;
    return verify_cert_common(instance, fingerprint, flags);
}

static DWORD xaxa_verify_changed_cert_ex(
    freerdp* instance,
    const char* host,
    UINT16 port,
    const char* common_name,
    const char* subject,
    const char* issuer,
    const char* new_fingerprint,
    const char* old_subject,
    const char* old_issuer,
    const char* old_fingerprint,
    DWORD flags
) {
    (void)host;
    (void)port;
    (void)common_name;
    (void)subject;
    (void)issuer;
    (void)old_subject;
    (void)old_issuer;
    (void)old_fingerprint;
    return verify_cert_common(instance, new_fingerprint, flags);
}

/* ---------- PreConnect / PostConnect / PostDisconnect ---------- */

static BOOL xaxa_pre_connect(freerdp* instance) {
    if (!instance || !instance->context || !instance->context->settings) return FALSE;
    rdpContext* context = instance->context;

    if (PubSub_SubscribeChannelConnected(context->pubSub, xaxa_on_channel_connected) < 0) {
        return FALSE;
    }
    if (PubSub_SubscribeChannelDisconnected(context->pubSub, xaxa_on_channel_disconnected) < 0) {
        return FALSE;
    }
    if (!freerdp_client_load_addins(context->channels, context->settings)) {
        return FALSE;
    }
    return TRUE;
}

static BOOL xaxa_post_connect(freerdp* instance) {
    if (!instance || !instance->context || !instance->context->update) return FALSE;
    rdpContext* context = instance->context;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;

    if (!gdi_init(instance, PIXEL_FORMAT_RGBX32)) {
        return FALSE;
    }

    rdpUpdate* update = context->update;
    xctx->orig_begin_paint = update->BeginPaint;
    xctx->orig_end_paint = update->EndPaint;
    update->BeginPaint = xaxa_begin_paint;
    update->EndPaint = xaxa_end_paint;
    update->DesktopResize = xaxa_desktop_resize;

    if (context->graphics) {
        rdpPointer ptr;
        memset(&ptr, 0, sizeof(ptr));
        ptr.size = sizeof(XaxaRdpPointer);
        ptr.New = xaxa_pointer_new;
        ptr.Free = xaxa_pointer_free;
        ptr.Set = xaxa_pointer_set;
        ptr.SetNull = xaxa_pointer_set_null;
        ptr.SetDefault = xaxa_pointer_set_default;
        ptr.SetPosition = xaxa_pointer_set_position;
        graphics_register_pointer(context->graphics, &ptr);
    }

    return TRUE;
}

static void xaxa_post_disconnect(freerdp* instance) {
    if (!instance || !instance->context) return;
    rdpContext* context = instance->context;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;

    (void)PubSub_UnsubscribeChannelConnected(context->pubSub, xaxa_on_channel_connected);
    (void)PubSub_UnsubscribeChannelDisconnected(context->pubSub, xaxa_on_channel_disconnected);
    gdi_free(instance);

    xctx->disp = NULL;
    xctx->cliprdr = NULL;
    xctx->disp_ready = 0;
    xctx->clip_ready = 0;
}

/* ---------- Command Execution (Runs on FreeRDP Session Thread) ---------- */

static void exec_pointer(XaxaRdpContext* xctx, const XaxaCmd* cmd) {
    rdpInput* input = xctx->context.input;
    if (!input) return;

    uint16_t x = cmd->u.pointer.x;
    uint16_t y = cmd->u.pointer.y;
    uint8_t buttons = cmd->u.pointer.buttons & 0x1Fu;
    int16_t wheel_delta = cmd->u.pointer.wheel_delta;
    int16_t wheel_x = cmd->u.pointer.wheel_x;

    if (x != xctx->mouse_x || y != xctx->mouse_y ||
        (buttons == xctx->mouse_buttons && wheel_delta == 0 && wheel_x == 0)) {
        (void)freerdp_input_send_mouse_event(input, PTR_FLAGS_MOVE, x, y);
        xctx->mouse_x = x;
        xctx->mouse_y = y;
    }

    static const struct { uint8_t mask; UINT16 flag; } std_btns[3] = {
        { 0x01u, PTR_FLAGS_BUTTON1 },
        { 0x02u, PTR_FLAGS_BUTTON2 },
        { 0x04u, PTR_FLAGS_BUTTON3 },
    };
    for (int i = 0; i < 3; ++i) {
        uint8_t want = (buttons & std_btns[i].mask) != 0;
        uint8_t prev = (xctx->mouse_buttons & std_btns[i].mask) != 0;
        if (want != prev) {
            UINT16 flags = std_btns[i].flag | (want ? PTR_FLAGS_DOWN : 0u);
            (void)freerdp_input_send_mouse_event(input, flags, x, y);
        }
    }

    static const struct { uint8_t mask; UINT16 flag; } ext_btns[2] = {
        { 0x08u, PTR_XFLAGS_BUTTON1 },
        { 0x10u, PTR_XFLAGS_BUTTON2 },
    };
    for (int i = 0; i < 2; ++i) {
        uint8_t want = (buttons & ext_btns[i].mask) != 0;
        uint8_t prev = (xctx->mouse_buttons & ext_btns[i].mask) != 0;
        if (want != prev) {
            UINT16 flags = ext_btns[i].flag | (want ? PTR_XFLAGS_DOWN : 0u);
            (void)freerdp_input_send_extended_mouse_event(input, flags, x, y);
        }
    }
    xctx->mouse_buttons = buttons;

    if (wheel_delta != 0) {
        int32_t clamped = wheel_delta;
        if (clamped > 255) clamped = 255;
        if (clamped < -255) clamped = -255;
        UINT16 flags = PTR_FLAGS_WHEEL | ((UINT16)clamped & WheelRotationMask);
        (void)freerdp_input_send_mouse_event(input, flags, x, y);
    }

    if (wheel_x != 0) {
        int32_t clamped = wheel_x;
        if (clamped > 255) clamped = 255;
        if (clamped < -255) clamped = -255;
        UINT16 flags = PTR_FLAGS_HWHEEL | ((UINT16)clamped & WheelRotationMask);
        (void)freerdp_input_send_mouse_event(input, flags, x, y);
    }
}

static void exec_key(XaxaRdpContext* xctx, uint8_t scancode, uint8_t extended, uint8_t down) {
    rdpInput* input = xctx->context.input;
    if (!input) {
        atomic_store(&xctx->queue_failed, 1);
        return;
    }

    uint32_t idx = (extended ? 256u : 0u) | (uint32_t)scancode;
    uint32_t word = idx >> 6;
    uint64_t bit = 1ULL << (idx & 63u);
    if (down) {
        xctx->pressed_keys[word] |= bit;
    } else {
        xctx->pressed_keys[word] &= ~bit;
    }

    UINT32 rdp_sc = MAKE_RDP_SCANCODE(scancode, extended != 0);
    if (!freerdp_input_send_keyboard_event_ex(input, down ? TRUE : FALSE, FALSE, rdp_sc))
        atomic_store(&xctx->queue_failed, 1);
}

static void exec_release_all(XaxaRdpContext* xctx) {
    rdpInput* input = xctx->context.input;
    if (!input) return;

    for (uint32_t w = 0; w < 8; ++w) {
        uint64_t mask = xctx->pressed_keys[w];
        if (mask == 0) continue;
        xctx->pressed_keys[w] = 0;
        for (uint32_t b = 0; b < 64; ++b) {
            if ((mask & (1ULL << b)) != 0) {
                uint32_t idx = (w << 6) | b;
                uint8_t sc = (uint8_t)(idx & 0xFFu);
                BOOL ext = (idx >= 256u) ? TRUE : FALSE;
                UINT32 rdp_sc = MAKE_RDP_SCANCODE(sc, ext);
                (void)freerdp_input_send_keyboard_event_ex(input, FALSE, FALSE, rdp_sc);
            }
        }
    }

    for (uint32_t word = 0; word < 1024; word++) {
        uint64_t mask = xctx->pressed_unicode[word];
        if (mask == 0) continue;
        xctx->pressed_unicode[word] = 0;
        for (uint32_t bit = 0; bit < 64; bit++) {
            if ((mask & (1ULL << bit)) &&
                !freerdp_input_send_unicode_keyboard_event(input, KBD_FLAGS_RELEASE, (UINT16)(word * 64 + bit)))
                atomic_store(&xctx->queue_failed, 1);
        }
    }

    if (xctx->mouse_buttons != 0) {
        uint16_t x = xctx->mouse_x;
        uint16_t y = xctx->mouse_y;
        if (xctx->mouse_buttons & 0x01u) (void)freerdp_input_send_mouse_event(input, PTR_FLAGS_BUTTON1, x, y);
        if (xctx->mouse_buttons & 0x02u) (void)freerdp_input_send_mouse_event(input, PTR_FLAGS_BUTTON2, x, y);
        if (xctx->mouse_buttons & 0x04u) (void)freerdp_input_send_mouse_event(input, PTR_FLAGS_BUTTON3, x, y);
        if (xctx->mouse_buttons & 0x08u) (void)freerdp_input_send_extended_mouse_event(input, PTR_XFLAGS_BUTTON1, x, y);
        if (xctx->mouse_buttons & 0x10u) (void)freerdp_input_send_extended_mouse_event(input, PTR_XFLAGS_BUTTON2, x, y);
        xctx->mouse_buttons = 0;
    }
}

static void exec_resize(XaxaRdpContext* xctx, uint32_t width, uint32_t height, uint32_t scale_factor);

static void send_or_queue_monitors(
    XaxaRdpContext* xctx,
    DISPLAY_CONTROL_MONITOR_LAYOUT* layouts,
    uint32_t count
) {
    if (!layouts || count == 0) {
        free(layouts);
        return;
    }
    EnterCriticalSection(&xctx->cmd_lock);
    DispClientContext* disp = xctx->disp_ready ? xctx->disp : NULL;
    if (!disp || !disp->SendMonitorLayout) {
        free(xctx->pending_monitors);
        xctx->pending_monitors = layouts;
        xctx->pending_monitor_count = count;
        layouts = NULL;
    }
    LeaveCriticalSection(&xctx->cmd_lock);
    if (layouts) {
        uint32_t max_m = xctx->disp_max_monitors > 0 ? xctx->disp_max_monitors : 1u;
        if (count > max_m) {
            int64_t left = 0, top = 0, right = 0, bottom = 0;
            uint32_t scale = 100;
            for (size_t i = 0; i < count; ++i) {
                const DISPLAY_CONTROL_MONITOR_LAYOUT* m = &layouts[i];
                int64_t r = (int64_t)m->Left + m->Width;
                int64_t b = (int64_t)m->Top + m->Height;
                if (m->Left < left) left = m->Left;
                if (m->Top < top) top = m->Top;
                if (r > right) right = r;
                if (b > bottom) bottom = b;
                if (m->Flags & DISPLAY_CONTROL_MONITOR_PRIMARY) scale = m->DesktopScaleFactor;
            }
            free(layouts);
            if (right - left <= DISPLAY_CONTROL_MAX_MONITOR_WIDTH &&
                bottom - top <= DISPLAY_CONTROL_MAX_MONITOR_HEIGHT)
                exec_resize(xctx, (uint32_t)(right - left), (uint32_t)(bottom - top), scale);
            return;
        }
        (void)disp->SendMonitorLayout(disp, count, layouts);
        free(layouts);
    }
}

static void exec_resize(XaxaRdpContext* xctx, uint32_t width, uint32_t height, uint32_t scale_factor) {
    DISPLAY_CONTROL_MONITOR_LAYOUT* layout =
        (DISPLAY_CONTROL_MONITOR_LAYOUT*)calloc(1, sizeof(DISPLAY_CONTROL_MONITOR_LAYOUT));
    if (!layout) return;

    uint32_t w = clamp_even_dim(width);
    uint32_t h = height < 200 ? 200 : (height > 8192 ? 8192 : height);
    layout->Flags = DISPLAY_CONTROL_MONITOR_PRIMARY;
    layout->Left = 0;
    layout->Top = 0;
    layout->Width = w;
    layout->Height = h;
    layout->PhysicalWidth = (w * 254u) / 960u;
    layout->PhysicalHeight = (h * 254u) / 960u;
    if (layout->PhysicalWidth < DISPLAY_CONTROL_MIN_PHYSICAL_MONITOR_WIDTH) {
        layout->PhysicalWidth = DISPLAY_CONTROL_MIN_PHYSICAL_MONITOR_WIDTH;
    }
    if (layout->PhysicalHeight < DISPLAY_CONTROL_MIN_PHYSICAL_MONITOR_HEIGHT) {
        layout->PhysicalHeight = DISPLAY_CONTROL_MIN_PHYSICAL_MONITOR_HEIGHT;
    }
    layout->Orientation = (w >= h) ? ORIENTATION_LANDSCAPE : ORIENTATION_PORTRAIT;
    layout->DesktopScaleFactor = (scale_factor >= 100u && scale_factor <= 500u) ? scale_factor : 100u;
    layout->DeviceScaleFactor = 100u;

    send_or_queue_monitors(xctx, layout, 1u);
}

/* Monitor layout with the primary at (0,0) and the others relative to it, sizes clamped.
 * Used both at connect (TS_UD_CS_MONITOR) and for Display Control. NULL on bad input; caller frees. */
static DISPLAY_CONTROL_MONITOR_LAYOUT* build_monitor_layouts(const XaxaRdpMonitor* items, size_t count) {
    if (!items || count == 0) return NULL;
    if (count > 16) return NULL;

    size_t primary_idx = 0;
    for (size_t i = 0; i < count; ++i) {
        if (items[i].is_primary) {
            primary_idx = i;
            break;
        }
    }
    int32_t origin_x = items[primary_idx].left;
    int32_t origin_y = items[primary_idx].top;

    DISPLAY_CONTROL_MONITOR_LAYOUT* layouts =
        (DISPLAY_CONTROL_MONITOR_LAYOUT*)calloc(count, sizeof(DISPLAY_CONTROL_MONITOR_LAYOUT));
    if (!layouts) return NULL;

    for (size_t i = 0; i < count; ++i) {
        uint32_t w = clamp_even_dim(items[i].width);
        uint32_t h = items[i].height < 200 ? 200 : (items[i].height > 8192 ? 8192 : items[i].height);
        layouts[i].Flags = (i == primary_idx) ? DISPLAY_CONTROL_MONITOR_PRIMARY : 0u;
        layouts[i].Left = (i == primary_idx) ? 0 : (items[i].left - origin_x);
        layouts[i].Top = (i == primary_idx) ? 0 : (items[i].top - origin_y);
        layouts[i].Width = w;
        layouts[i].Height = h;
        layouts[i].PhysicalWidth = (w * 254u) / 960u;
        layouts[i].PhysicalHeight = (h * 254u) / 960u;
        if (layouts[i].PhysicalWidth < DISPLAY_CONTROL_MIN_PHYSICAL_MONITOR_WIDTH) {
            layouts[i].PhysicalWidth = DISPLAY_CONTROL_MIN_PHYSICAL_MONITOR_WIDTH;
        }
        if (layouts[i].PhysicalHeight < DISPLAY_CONTROL_MIN_PHYSICAL_MONITOR_HEIGHT) {
            layouts[i].PhysicalHeight = DISPLAY_CONTROL_MIN_PHYSICAL_MONITOR_HEIGHT;
        }
        layouts[i].Orientation = (w >= h) ? ORIENTATION_LANDSCAPE : ORIENTATION_PORTRAIT;
        uint32_t sf = items[i].scale_factor;
        layouts[i].DesktopScaleFactor = (sf >= 100u && sf <= 500u) ? sf : 100u;
        layouts[i].DeviceScaleFactor = 100u;
    }
    return layouts;
}

static void exec_set_monitors(XaxaRdpContext* xctx, const XaxaRdpMonitor* items, size_t count) {
    DISPLAY_CONTROL_MONITOR_LAYOUT* layouts = build_monitor_layouts(items, count);
    if (layouts) send_or_queue_monitors(xctx, layouts, (uint32_t)count);
}

/* Initial multi-monitor layout (MS-RDPBCGR TS_UD_CS_MONITOR), the same normalization as Display Control. */
static BOOL set_initial_monitors(rdpSettings* s, const XaxaRdpMonitor* items, size_t count) {
    DISPLAY_CONTROL_MONITOR_LAYOUT* layouts = build_monitor_layouts(items, count);
    if (!layouts) return FALSE;
    BOOL ok = freerdp_settings_set_pointer_len(s, FreeRDP_MonitorDefArray, NULL, count);
    int32_t left = 0, top = 0, right = 0, bottom = 0; /* the primary is at (0,0) */
    for (size_t i = 0; ok && i < count; ++i) {
        rdpMonitor* m = (rdpMonitor*)freerdp_settings_get_pointer_array_writable(s, FreeRDP_MonitorDefArray, i);
        if (!m) {
            ok = FALSE;
            break;
        }
        const DISPLAY_CONTROL_MONITOR_LAYOUT* l = &layouts[i];
        m->x = l->Left;
        m->y = l->Top;
        m->width = (INT32)l->Width;
        m->height = (INT32)l->Height;
        m->is_primary = (l->Flags & DISPLAY_CONTROL_MONITOR_PRIMARY) ? 1u : 0u;
        m->orig_screen = (UINT32)i;
        m->attributes.physicalWidth = l->PhysicalWidth;
        m->attributes.physicalHeight = l->PhysicalHeight;
        m->attributes.orientation = l->Orientation;
        m->attributes.desktopScaleFactor = l->DesktopScaleFactor;
        m->attributes.deviceScaleFactor = l->DeviceScaleFactor;
        if (m->x < left) left = m->x;
        if (m->y < top) top = m->y;
        if (m->x + m->width > right) right = m->x + m->width;
        if (m->y + m->height > bottom) bottom = m->y + m->height;
    }
    free(layouts);
    /* The core data keeps a 16-bit size; the server takes the real desktop from the monitor array. */
    uint32_t width = (uint32_t)(right - left), height = (uint32_t)(bottom - top);
    ok &= freerdp_settings_set_uint32(s, FreeRDP_MonitorCount, (UINT32)count);
    ok &= freerdp_settings_set_bool(s, FreeRDP_UseMultimon, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_HasMonitorAttributes, TRUE);
    ok &= freerdp_settings_set_uint32(s, FreeRDP_DesktopWidth, width > 8192u ? 8192u : width);
    ok &= freerdp_settings_set_uint32(s, FreeRDP_DesktopHeight, height > 8192u ? 8192u : height);
    return ok;
}

/* GFX, resize and paint run on FreeRDP's dynamic channel thread. FreeRDP replaces the framebuffer
 * under the update lock, so the session thread reads it under the same lock.
 * Lock order: gfx_lock, then the update lock, then the Rust mutexes in the callbacks. */
static void lock_framebuffer(XaxaRdpContext* xctx) {
    EnterCriticalSection(&xctx->gfx_lock);
    rdp_update_lock(xctx->context.update);
}

static void unlock_framebuffer(XaxaRdpContext* xctx) {
    rdp_update_unlock(xctx->context.update);
    LeaveCriticalSection(&xctx->gfx_lock);
}

static void drain_commands(XaxaRdpContext* xctx) {
    EnterCriticalSection(&xctx->cmd_lock);
    XaxaCmd* head = xctx->cmd_head;
    XaxaCmd* tail = NULL;
    size_t count = 0, bytes = 0;
    while (xctx->cmd_head && count < 64) {
        tail = xctx->cmd_head;
        if (tail->kind == CMD_CLIPBOARD_SEND) bytes += tail->u.clip.len;
        xctx->cmd_head = tail->next;
        count++;
    }
    if (tail) tail->next = NULL;
    if (!xctx->cmd_head) xctx->cmd_tail = NULL;
    else (void)SetEvent(xctx->wakeup_event);
    LeaveCriticalSection(&xctx->cmd_lock);
    if (!head) return;

    while (head) {
        XaxaCmd* cmd = head;
        head = cmd->next;

        switch (cmd->kind) {
            case CMD_POINTER:
                exec_pointer(xctx, cmd);
                break;
            case CMD_KEY:
                exec_key(xctx, cmd->u.key.scancode, cmd->u.key.extended, cmd->u.key.down);
                break;
            case CMD_UNICODE: {
                uint16_t unit = cmd->u.unicode.code_unit;
                uint64_t bit = 1ULL << (unit % 64u);
                if (cmd->u.unicode.down) xctx->pressed_unicode[unit / 64u] |= bit;
                else xctx->pressed_unicode[unit / 64u] &= ~bit;
                UINT16 flags = cmd->u.unicode.down ? 0u : KBD_FLAGS_RELEASE;
                if (!xctx->context.input ||
                    !freerdp_input_send_unicode_keyboard_event(xctx->context.input, flags, unit))
                    atomic_store(&xctx->queue_failed, 1);
                break;
            }
            case CMD_SYNC_LOCKS:
                if (xctx->context.input) {
                    UINT32 flags = 0;
                    if (cmd->u.locks.scroll_lock) flags |= KBD_SYNC_SCROLL_LOCK;
                    if (cmd->u.locks.num_lock) flags |= KBD_SYNC_NUM_LOCK;
                    if (cmd->u.locks.caps_lock) flags |= KBD_SYNC_CAPS_LOCK;
                    (void)freerdp_input_send_synchronize_event(xctx->context.input, flags);
                }
                break;
            case CMD_RELEASE_ALL:
                exec_release_all(xctx);
                break;
            case CMD_RESIZE:
                exec_resize(xctx, cmd->u.resize.width, cmd->u.resize.height, cmd->u.resize.scale_factor);
                break;
            case CMD_SET_MONITORS:
                exec_set_monitors(xctx, cmd->u.monitors.items, cmd->u.monitors.count);
                break;
            case CMD_CLIPBOARD_SEND: {
                /* No text: withdraw ours, but leave a clipboard the server filled itself alone. */
                uint8_t has_text = cmd->u.clip.len > 0;
                EnterCriticalSection(&xctx->clip_lock);
                uint8_t announce = has_text || xctx->clip_owner;
                xctx->clip_owner = has_text;
                free(xctx->local_clip_utf8);
                xctx->local_clip_utf8 = cmd->u.clip.utf8;
                xctx->local_clip_len = cmd->u.clip.len;
                xctx->clip_held = 0;
                /* What was copied here is newer than what was missed. */
                xctx->clip_missed = 0;
                cmd->u.clip.utf8 = NULL;
                cmd->u.clip.len = 0;
                LeaveCriticalSection(&xctx->clip_lock);
                if (announce && xctx->cliprdr && xctx->clip_ready) {
                    (void)xaxa_clip_send_format_list(xctx->cliprdr, has_text);
                }
                break;
            }
            case CMD_SET_CLIPBOARD_ENABLED:
                EnterCriticalSection(&xctx->clip_lock);
                /* A switch between other tabs does not start the time again. */
                if (cmd->u.flag.leaving && !xctx->clipboard_enabled) {
                    LeaveCriticalSection(&xctx->clip_lock);
                    break;
                }
                xctx->clipboard_enabled = cmd->u.flag.enabled;
                xctx->clip_late_until = 0;
                if (!xctx->clipboard_enabled) {
                    uint8_t open_text = xctx->clip_inflight && !xctx->discard_clip &&
                        xctx->pending_clip_kind == XAXA_CLIP_KIND_TEXT;
                    if (open_text && cmd->u.flag.leaving) {
                        xctx->clip_late_until = GetTickCount64() + XAXA_CLIP_LATE_MS;
                    } else {
                        if (open_text ||
                            (xctx->queued_clip_fmt && xctx->queued_clip_kind == XAXA_CLIP_KIND_TEXT)) {
                            xctx->clip_missed = 1;
                        }
                        xctx->discard_clip = 1;
                    }
                    xctx->queued_clip_fmt = 0;
                }
                xctx->clip_held = !xctx->clipboard_enabled;
                LeaveCriticalSection(&xctx->clip_lock);
                break;
            case CMD_FETCH_MISSED_CLIPBOARD: {
                EnterCriticalSection(&xctx->clip_lock);
                uint8_t missed = xctx->clipboard_enabled && xctx->clip_missed;
                if (missed) xctx->clip_missed = 0;
                LeaveCriticalSection(&xctx->clip_lock);
                if (missed && xctx->cliprdr && xctx->clip_ready) {
                    (void)want_clip_format(xctx->cliprdr, XAXA_CF_UNICODETEXT, XAXA_CLIP_KIND_TEXT);
                }
                break;
            }
            case CMD_REPAINT_FULL:
                /* A view that was just attached has no report yet. */
                xctx->stats_idle_sent = 0;
                lock_framebuffer(xctx);
                if (xctx->callbacks.on_repaint && xctx->context.gdi &&
                    xctx->context.gdi->primary_buffer &&
                    xctx->context.gdi->width > 0 && xctx->context.gdi->height > 0) {
#ifdef XAXA_HAS_AVCODEC
                    if (!sync_yuv_surfaces_to_gdi(xctx)) {
                        atomic_store(&xctx->queue_failed, 2);
                        unlock_framebuffer(xctx);
                        break;
                    }
#endif
                    xctx->callbacks.on_repaint(
                        xctx->callbacks.userdata,
                        cmd->u.repaint.tag,
                        (uint16_t)xctx->context.gdi->width,
                        (uint16_t)xctx->context.gdi->height,
                        xctx->context.gdi->primary_buffer,
                        xctx->context.gdi->stride
                    );
                }
                unlock_framebuffer(xctx);
                break;
            case CMD_SET_OUTPUT_VISIBLE: {
                rdpContext* ctx = &xctx->context;
                rdpGdi* gdi = ctx->gdi;
                /* Only when the server advertised suppressOutputSupport (General Capability Set). */
                if (ctx->update && ctx->update->SuppressOutput && gdi && gdi->width > 0 && gdi->height > 0 &&
                    freerdp_settings_get_bool(ctx->settings, FreeRDP_SuppressOutput)) {
                    /* Same full-desktop area xfreerdp sends on MapNotify. */
                    RECTANGLE_16 area = { 0, 0, (UINT16)gdi->width, (UINT16)gdi->height };
                    (void)ctx->update->SuppressOutput(ctx, cmd->u.flag.enabled, &area);
                }
                break;
            }
            case CMD_RECORD_SNAPSHOT:
                lock_framebuffer(xctx);
                if (xctx->callbacks.on_snapshot && xctx->context.gdi &&
                    xctx->context.gdi->primary_buffer &&
                    xctx->context.gdi->width > 0 && xctx->context.gdi->height > 0) {
#ifdef XAXA_HAS_AVCODEC
                    if (!sync_yuv_surfaces_to_gdi(xctx)) {
                        atomic_store(&xctx->queue_failed, 2);
                        unlock_framebuffer(xctx);
                        break;
                    }
#endif
                    xctx->callbacks.on_snapshot(
                        xctx->callbacks.userdata,
                        (uint16_t)xctx->context.gdi->width,
                        (uint16_t)xctx->context.gdi->height,
                        xctx->context.gdi->primary_buffer,
                        xctx->context.gdi->stride
                    );
                }
                unlock_framebuffer(xctx);
                break;
        }
        free_cmd(cmd);
    }
    /* Subtract the handled commands only after they were sent. */
    EnterCriticalSection(&xctx->cmd_lock);
    xctx->cmd_count -= count;
    xctx->cmd_bytes -= bytes;
    LeaveCriticalSection(&xctx->cmd_lock);
}

/* ---------- Auth Error Classification ---------- */

static int is_auth_error_code(UINT32 err) {
    switch (err) {
        case FREERDP_ERROR_AUTHENTICATION_FAILED:
        case FREERDP_ERROR_CONNECT_LOGON_FAILURE:
        case FREERDP_ERROR_CONNECT_WRONG_PASSWORD:
        case FREERDP_ERROR_CONNECT_ACCESS_DENIED:
        case FREERDP_ERROR_CONNECT_PASSWORD_EXPIRED:
        case FREERDP_ERROR_CONNECT_PASSWORD_MUST_CHANGE:
        case FREERDP_ERROR_CONNECT_PASSWORD_CERTAINLY_EXPIRED:
        case FREERDP_ERROR_CONNECT_ACCOUNT_LOCKED_OUT:
        case FREERDP_ERROR_CONNECT_ACCOUNT_DISABLED:
        case FREERDP_ERROR_CONNECT_ACCOUNT_RESTRICTION:
        case FREERDP_ERROR_CONNECT_ACCOUNT_EXPIRED:
        case FREERDP_ERROR_CONNECT_LOGON_TYPE_NOT_GRANTED:
        case FREERDP_ERROR_CONNECT_NO_OR_MISSING_CREDENTIALS:
        case FREERDP_ERROR_SERVER_FRESH_CREDENTIALS_REQUIRED:
            return 1;
        default:
            return 0;
    }
}

static void free_instance_resources(freerdp* instance) {
    if (!instance) return;
    if (instance->context) {
        XaxaRdpContext* xctx = (XaxaRdpContext*)instance->context;

        EnterCriticalSection(&xctx->cmd_lock);
        XaxaCmd* cur = xctx->cmd_head;
        xctx->cmd_head = NULL;
        xctx->cmd_tail = NULL;
        LeaveCriticalSection(&xctx->cmd_lock);
        while (cur) {
            XaxaCmd* next = cur->next;
            free_cmd(cur);
            cur = next;
        }

#ifdef XAXA_HAS_AVCODEC
        yuv_surfaces_free_all(xctx);
#endif
        free(xctx->pinned_cert_fp);
        xctx->pinned_cert_fp = NULL;
        free(xctx->pending_monitors);
        xctx->pending_monitors = NULL;
        free(xctx->local_clip_utf8);
        xctx->local_clip_utf8 = NULL;
        free(xctx->silence_buf);
        xctx->silence_buf = NULL;
        if (xctx->wakeup_event) {
            CloseHandle(xctx->wakeup_event);
            xctx->wakeup_event = NULL;
        }

        DeleteCriticalSection(&xctx->cmd_lock);
        DeleteCriticalSection(&xctx->clip_lock);
        DeleteCriticalSection(&xctx->rdpsnd_lock);
        DeleteCriticalSection(&xctx->gfx_lock);

        freerdp_context_free(instance);
    }
    freerdp_free(instance);
}

/* ---------- Public C API ---------- */

XaxaRdpSession* xaxa_freerdp_new(const XaxaRdpConfig* cfg, const XaxaRdpCallbacks* cbs) {
    if (!cfg || !cbs || !cfg->host || !cfg->username || !cfg->password) return NULL;
    (void)InitOnceExecuteOnce(&g_addin_once, register_addin_once, NULL, NULL);

    freerdp* instance = freerdp_new();
    if (!instance) return NULL;

    instance->ContextSize = sizeof(XaxaRdpContext);
    instance->PreConnect = xaxa_pre_connect;
    instance->PostConnect = xaxa_post_connect;
    instance->PostDisconnect = xaxa_post_disconnect;
    instance->VerifyCertificateEx = xaxa_verify_cert_ex;
    instance->VerifyChangedCertificateEx = xaxa_verify_changed_cert_ex;
    instance->LoadChannels = freerdp_client_load_channels;

    if (!freerdp_context_new(instance)) {
        freerdp_free(instance);
        return NULL;
    }

    XaxaRdpContext* xctx = (XaxaRdpContext*)instance->context;
    xctx->magic = XAXA_CTX_MAGIC;
    xctx->callbacks = *cbs;
    xctx->enable_server_pointer = cfg->enable_server_pointer ? 1 : 0;
    xctx->gpu_video = cfg->gpu_video ? 1 : 0;
    xctx->clipboard_enabled = cfg->clipboard ? 1 : 0;
    xctx->disp_max_monitors = 1;
    atomic_init(&xctx->audio_muted, 0);
    atomic_init(&xctx->stop_requested, 0);
    atomic_init(&xctx->queue_failed, 0);
    InitializeCriticalSection(&xctx->cmd_lock);
    InitializeCriticalSection(&xctx->clip_lock);
    InitializeCriticalSection(&xctx->rdpsnd_lock);
    InitializeCriticalSection(&xctx->gfx_lock);
    xctx->wakeup_event = CreateEvent(NULL, TRUE, FALSE, NULL);
    if (cfg->pinned_cert_fp && cfg->pinned_cert_fp[0] != '\0') {
        xctx->pinned_cert_fp = strdup(cfg->pinned_cert_fp);
    }

    rdpSettings* s = instance->context->settings;
    BOOL ok = TRUE;
    ok &= freerdp_settings_set_string(s, FreeRDP_ServerHostname, cfg->host);
    ok &= freerdp_settings_set_uint32(s, FreeRDP_ServerPort, cfg->port);
    ok &= freerdp_settings_set_string(s, FreeRDP_Username, cfg->username);
    ok &= freerdp_settings_set_string(s, FreeRDP_Password, cfg->password);
    if (cfg->domain && cfg->domain[0] != '\0') {
        ok &= freerdp_settings_set_string(s, FreeRDP_Domain, cfg->domain);
    }
    ok &= freerdp_settings_set_string(s, FreeRDP_ClientHostname, "xaxa-terminal");

    /* Display & software GDI in RGBA32 */
    ok &= freerdp_settings_set_uint32(s, FreeRDP_DesktopWidth, cfg->width > 0 ? cfg->width : 1280u);
    ok &= freerdp_settings_set_uint32(s, FreeRDP_DesktopHeight, cfg->height > 0 ? cfg->height : 720u);
    ok &= freerdp_settings_set_uint32(s, FreeRDP_ColorDepth, 32u);
    ok &= freerdp_settings_set_bool(s, FreeRDP_SoftwareGdi, TRUE);
    ok &= freerdp_settings_set_uint32(s, FreeRDP_OsMajorType, OSMAJORTYPE_UNIX);

    if (cfg->scale_factor >= 100u && cfg->scale_factor <= 500u && cfg->scale_factor != 100u) {
        ok &= freerdp_settings_set_uint32(s, FreeRDP_DesktopScaleFactor, cfg->scale_factor);
        ok &= freerdp_settings_set_uint32(s, FreeRDP_DeviceScaleFactor, 100u);
    }

    /* MS-RDPEGFX (H.264 / AVC444 / Progressive) — Remmina parity! */
    ok &= freerdp_settings_set_bool(s, FreeRDP_SupportDynamicChannels, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_SupportGraphicsPipeline, TRUE);
    /* Progressive/RFX decode would otherwise create WinPR's default thread pool (one thread
     * per CPU plus an eventfd each) once per process and never release it on disconnect. */
    ok &= freerdp_settings_set_uint32(s, FreeRDP_ThreadingFlags, THREADING_FLAGS_DISABLE_THREADS);
    ok &= freerdp_settings_set_bool(s, FreeRDP_NSCodec, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_GfxH264, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_GfxProgressive, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_GfxProgressiveV2, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_SupportMultitransport, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_SupportHeartbeatPdu, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_TcpKeepAlive, TRUE);
    ok &= freerdp_settings_set_uint32(s, FreeRDP_TcpConnectTimeout, 15000u);

    if (cfg->quality == XAXA_QUALITY_LOW) {
        ok &= freerdp_set_connection_type(s, CONNECTION_TYPE_BROADBAND_LOW);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GfxAVC444, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GfxAVC444v2, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableWallpaper, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableFullWindowDrag, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableMenuAnims, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableThemes, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableCursorShadow, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_AllowFontSmoothing, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_AllowDesktopComposition, FALSE);
    } else if (cfg->quality == XAXA_QUALITY_LAN) {
        ok &= freerdp_set_connection_type(s, CONNECTION_TYPE_LAN);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GfxAVC444, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GfxAVC444v2, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableWallpaper, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableFullWindowDrag, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableMenuAnims, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableThemes, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableCursorShadow, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_AllowFontSmoothing, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_AllowDesktopComposition, TRUE);
    } else {
        ok &= freerdp_set_connection_type(s, CONNECTION_TYPE_AUTODETECT);
        ok &= freerdp_settings_set_bool(s, FreeRDP_NetworkAutoDetect, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GfxAVC444, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GfxAVC444v2, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableWallpaper, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableFullWindowDrag, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableMenuAnims, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableThemes, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DisableCursorShadow, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_AllowFontSmoothing, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_AllowDesktopComposition, TRUE);
    }
    ok &= freerdp_settings_set_bool(s, FreeRDP_CompressionEnabled, TRUE);
    freerdp_performance_flags_make(s);

    /* Input & Display Control & Clipboard */
    ok &= freerdp_settings_set_bool(s, FreeRDP_UnicodeInput, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_FastPathInput, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_FastPathOutput, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_HasExtendedMouseEvent, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_HasHorizontalWheel, TRUE);
    if (cfg->keyboard_layout != 0) {
        ok &= freerdp_settings_set_uint32(s, FreeRDP_KeyboardLayout, cfg->keyboard_layout);
    }
    ok &= freerdp_settings_set_bool(s, FreeRDP_SupportDisplayControl, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_DynamicResolutionUpdate, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_DesktopResize, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_SupportMonitorLayoutPdu, TRUE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_RedirectClipboard, TRUE);

    /* Audio playback (both SVC rdpsnd and DVC AUDIO_PLAYBACK_DVC for Windows 11!) */
    if (cfg->audio) {
        ok &= freerdp_settings_set_bool(s, FreeRDP_AudioPlayback, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_RemoteConsoleAudio, FALSE);
        const char* rdpsnd_args[1] = { "rdpsnd" };
        ok &= freerdp_client_add_static_channel(s, 1, rdpsnd_args);
        ok &= freerdp_client_add_dynamic_channel(s, 1, rdpsnd_args);
    } else {
        ok &= freerdp_settings_set_bool(s, FreeRDP_AudioPlayback, FALSE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_RemoteConsoleAudio, FALSE);
    }

    /* Microphone capture (AUDIN) */
    if (cfg->microphone) {
        ok &= freerdp_settings_set_bool(s, FreeRDP_AudioCapture, TRUE);
        const char* audin_args[1] = { "audin" };
        ok &= freerdp_client_add_dynamic_channel(s, 1, audin_args);
    }

    /* Optional shared folder (/drive:XAXA,<path>) */
    if (cfg->shared_folder && cfg->shared_folder[0] != '\0') {
        const char* drive_args[3] = { "drive", "XAXA", cfg->shared_folder };
        ok &= freerdp_client_add_device_channel(s, 3, drive_args);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DeviceRedirection, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_RedirectDrives, TRUE);
    }

    if (cfg->printers) {
        const char* printer_args[1] = { "printer" };
        ok &= freerdp_client_add_device_channel(s, 1, printer_args);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DeviceRedirection, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_RedirectPrinters, TRUE);
    }
    if (cfg->smartcards) {
        const char* smartcard_args[1] = { "smartcard" };
        ok &= freerdp_client_add_device_channel(s, 1, smartcard_args);
        ok &= freerdp_settings_set_bool(s, FreeRDP_DeviceRedirection, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_RedirectSmartCards, TRUE);
    }

    if (cfg->admin_session) {
        ok &= freerdp_settings_set_bool(s, FreeRDP_ConsoleSession, TRUE);
    }
    if (cfg->start_program && cfg->start_program[0] != '\0') {
        ok &= freerdp_settings_set_string(s, FreeRDP_AlternateShell, cfg->start_program);
        ok &= freerdp_settings_set_string(s, FreeRDP_ShellWorkingDirectory, "");
    }
    if (cfg->load_balance_info && cfg->load_balance_info[0] != '\0') {
        size_t lb_len = strlen(cfg->load_balance_info);
        ok &= freerdp_settings_set_pointer_len(s, FreeRDP_LoadBalanceInfo, cfg->load_balance_info, lb_len);
    }

    /* RD Gateway: HTTP or RPC transport, whichever the gateway offers */
    if (cfg->gateway_host && cfg->gateway_host[0] != '\0') {
        ok &= freerdp_set_gateway_usage_method(s, TSC_PROXY_MODE_DIRECT);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GatewayEnabled, TRUE);
        ok &= freerdp_settings_set_string(s, FreeRDP_GatewayHostname, cfg->gateway_host);
        ok &= freerdp_settings_set_uint32(s, FreeRDP_GatewayPort, cfg->gateway_port ? cfg->gateway_port : 443u);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GatewayHttpTransport, TRUE);
        ok &= freerdp_settings_set_bool(s, FreeRDP_GatewayRpcTransport, TRUE);
        /* The gateway signs in with the session credentials (a separate gateway account would need its
         * own vault secret; sending the session password to another account would leak it). */
        ok &= freerdp_settings_set_bool(s, FreeRDP_GatewayUseSameCredentials, TRUE);
        ok &= freerdp_settings_set_string(s, FreeRDP_GatewayUsername, cfg->username);
        if (cfg->domain && cfg->domain[0] != '\0') {
            ok &= freerdp_settings_set_string(s, FreeRDP_GatewayDomain, cfg->domain);
        }
        ok &= freerdp_settings_set_string(s, FreeRDP_GatewayPassword, cfg->password);
    }

    if (cfg->monitors && cfg->monitor_count > 1) {
        ok &= set_initial_monitors(s, cfg->monitors, cfg->monitor_count);
    }

    /* TLS/NLA security + SHA-256 fingerprint callbacks */
    BOOL nla = cfg->security_nla || !cfg->security_tls;
    BOOL tls = cfg->security_tls || !cfg->security_nla;
    ok &= freerdp_settings_set_bool(s, FreeRDP_NlaSecurity, nla);
    ok &= freerdp_settings_set_bool(s, FreeRDP_TlsSecurity, tls);
    ok &= freerdp_settings_set_bool(s, FreeRDP_RdpSecurity, FALSE);
    if (cfg->legacy_tls) {
        /* OpenSSL security level 0 still accepts the TLS 1.0 / weak ciphers old servers offer. */
        ok &= freerdp_settings_set_uint32(s, FreeRDP_TlsSecLevel, 0u);
    }
    ok &= freerdp_settings_set_bool(s, FreeRDP_IgnoreCertificate, FALSE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_AutoAcceptCertificate, FALSE);
    ok &= freerdp_settings_set_bool(s, FreeRDP_CertificateCallbackPreferPEM, FALSE);

    if (!ok || !xctx->wakeup_event) {
        free_instance_resources(instance);
        return NULL;
    }

    XaxaRdpSession* sess = (XaxaRdpSession*)calloc(1, sizeof(XaxaRdpSession));
    if (!sess) {
        free_instance_resources(instance);
        return NULL;
    }
    sess->instance = instance;
    return sess;
}

int32_t xaxa_freerdp_connect(XaxaRdpSession* sess, XaxaRdpConnectOut* out) {
    if (!sess || !sess->instance || !sess->instance->context || !out) {
        return XAXA_RDP_ERROR;
    }
    memset(out, 0, sizeof(*out));
    XaxaRdpContext* xctx = (XaxaRdpContext*)sess->instance->context;

    if (freerdp_connect(sess->instance)) {
        rdpGdi* gdi = sess->instance->context->gdi;
        out->status = XAXA_RDP_OK;
        out->width = (gdi && gdi->width > 0) ? (uint16_t)gdi->width : 1280u;
        out->height = (gdi && gdi->height > 0) ? (uint16_t)gdi->height : 720u;
        return XAXA_RDP_OK;
    }

    if (xctx->gateway_cert_rejected) {
        out->status = XAXA_RDP_GATEWAY_CERT;
        return XAXA_RDP_GATEWAY_CERT;
    }
    if (xctx->cert_rejected) {
        out->status = XAXA_RDP_CERT_UNTRUSTED;
        out->cert_is_changed = xctx->cert_is_changed;
        copy_cstr(out->cert_fp, sizeof(out->cert_fp), xctx->cert_fp);
        return XAXA_RDP_CERT_UNTRUSTED;
    }

    UINT32 err = freerdp_get_last_error(sess->instance->context);
    out->error_code = err;
    const char* msg = freerdp_get_last_error_string(err);
    if (!msg || msg[0] == '\0') {
        msg = freerdp_get_last_error_name(err);
    }
    copy_cstr(out->error_msg, sizeof(out->error_msg), msg ? msg : "connection failed");

    if (is_auth_error_code(err)) {
        out->status = XAXA_RDP_AUTH_FAILED;
        return XAXA_RDP_AUTH_FAILED;
    }

    out->status = XAXA_RDP_ERROR;
    return XAXA_RDP_ERROR;
}

void xaxa_freerdp_run_loop(
    XaxaRdpSession* sess,
    uint32_t* out_error_code,
    char* out_error_msg,
    size_t out_error_msg_cap
) {
    if (out_error_code) *out_error_code = 0;
    if (out_error_msg && out_error_msg_cap > 0) out_error_msg[0] = '\0';
    if (!sess || !sess->instance || !sess->instance->context) return;

    rdpContext* context = sess->instance->context;
    XaxaRdpContext* xctx = (XaxaRdpContext*)context;
    HANDLE handles[MAXIMUM_WAIT_OBJECTS];

    while (!atomic_load(&xctx->stop_requested) && !atomic_load(&xctx->queue_failed) && !freerdp_shall_disconnect_context(context)) {
        drain_commands(xctx);

        handles[0] = xctx->wakeup_event;
        DWORD ncount = freerdp_get_event_handles(context, &handles[1], MAXIMUM_WAIT_OBJECTS - 1);
        if (ncount == 0) {
            break;
        }

        DWORD status = WaitForMultipleObjects(ncount + 1, handles, FALSE, 50);
        if (status == WAIT_FAILED) {
            break;
        }
        if (status == WAIT_OBJECT_0) {
            (void)ResetEvent(xctx->wakeup_event);
            drain_commands(xctx);
        }
        if (!freerdp_check_event_handles(context)) {
            break;
        }
        maybe_emit_stats(xctx);
    }

    if (atomic_load(&xctx->queue_failed)) {
        if (out_error_code) *out_error_code = 1;
        copy_cstr(out_error_msg, out_error_msg_cap, atomic_load(&xctx->queue_failed) == 2 ? "err.rdp.closed" : "err.desktop.busy");
    } else if (!atomic_load(&xctx->stop_requested)) {
        UINT32 err = freerdp_get_last_error(context);
        if (out_error_code) *out_error_code = err;
        if (out_error_msg && out_error_msg_cap > 0 && err != FREERDP_ERROR_SUCCESS) {
            const char* msg = freerdp_get_last_error_string(err);
            if (!msg || msg[0] == '\0') msg = freerdp_get_last_error_name(err);
            copy_cstr(out_error_msg, out_error_msg_cap, msg);
        }
    }

    (void)freerdp_disconnect(sess->instance);
}

void xaxa_freerdp_request_stop(XaxaRdpSession* sess) {
    if (!sess || !sess->instance || !sess->instance->context) return;
    XaxaRdpContext* xctx = (XaxaRdpContext*)sess->instance->context;
    atomic_store(&xctx->stop_requested, 1);
    (void)freerdp_abort_connect_context(sess->instance->context);
    if (xctx->wakeup_event) {
        (void)SetEvent(xctx->wakeup_event);
    }
}

void xaxa_freerdp_free(XaxaRdpSession* sess) {
    if (!sess) return;
    free_instance_resources(sess->instance);
    sess->instance = NULL;
    free(sess);
}

void xaxa_freerdp_send_pointer(
    XaxaRdpSession* sess,
    uint16_t x,
    uint16_t y,
    uint8_t buttons,
    int16_t wheel_delta,
    int16_t wheel_x
) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_POINTER;
    cmd->u.pointer.x = x;
    cmd->u.pointer.y = y;
    cmd->u.pointer.buttons = buttons;
    cmd->u.pointer.wheel_delta = wheel_delta;
    cmd->u.pointer.wheel_x = wheel_x;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_send_key(XaxaRdpSession* sess, uint8_t scancode, uint8_t extended, uint8_t down) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_KEY;
    cmd->u.key.scancode = scancode;
    cmd->u.key.extended = extended;
    cmd->u.key.down = down;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_send_unicode(XaxaRdpSession* sess, uint16_t code_unit, uint8_t down) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_UNICODE;
    cmd->u.unicode.code_unit = code_unit;
    cmd->u.unicode.down = down;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_sync_locks(
    XaxaRdpSession* sess,
    uint8_t scroll_lock,
    uint8_t num_lock,
    uint8_t caps_lock
) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_SYNC_LOCKS;
    cmd->u.locks.scroll_lock = scroll_lock;
    cmd->u.locks.num_lock = num_lock;
    cmd->u.locks.caps_lock = caps_lock;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_release_all(XaxaRdpSession* sess) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_RELEASE_ALL;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_resize(
    XaxaRdpSession* sess,
    uint32_t width,
    uint32_t height,
    uint32_t scale_factor
) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_RESIZE;
    cmd->u.resize.width = width;
    cmd->u.resize.height = height;
    cmd->u.resize.scale_factor = scale_factor;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_set_monitors(
    XaxaRdpSession* sess,
    const XaxaRdpMonitor* monitors,
    size_t count
) {
    if (!monitors || count == 0 || count > 16) return;
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    XaxaRdpMonitor* copy = (XaxaRdpMonitor*)malloc(count * sizeof(XaxaRdpMonitor));
    if (!copy) {
        free(cmd);
        return;
    }
    memcpy(copy, monitors, count * sizeof(XaxaRdpMonitor));
    cmd->kind = CMD_SET_MONITORS;
    cmd->u.monitors.items = copy;
    cmd->u.monitors.count = count;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_clipboard_send(XaxaRdpSession* sess, const char* utf8, size_t len) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    if (len > 8u * 1024u * 1024u || (!utf8 && len > 0)) {
        free(cmd);
        return;
    }
    char* copy = (char*)malloc(len + 1u);
    if (!copy) {
        free(cmd);
        return;
    }
    if (utf8 && len > 0) {
        memcpy(copy, utf8, len);
    }
    copy[len] = '\0';
    cmd->kind = CMD_CLIPBOARD_SEND;
    cmd->u.clip.utf8 = copy;
    cmd->u.clip.len = len;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_set_clipboard_enabled(XaxaRdpSession* sess, uint8_t enabled, uint8_t leaving) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_SET_CLIPBOARD_ENABLED;
    cmd->u.flag.enabled = enabled ? 1 : 0;
    cmd->u.flag.leaving = leaving ? 1 : 0;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_fetch_missed_clipboard(XaxaRdpSession* sess) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_FETCH_MISSED_CLIPBOARD;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_set_audio_muted(XaxaRdpSession* sess, uint8_t muted) {
    if (!sess || !sess->instance || !sess->instance->context) return;
    XaxaRdpContext* xctx = (XaxaRdpContext*)sess->instance->context;
    atomic_store(&xctx->audio_muted, muted ? 1 : 0);
}

void xaxa_freerdp_request_repaint(XaxaRdpSession* sess, uint64_t tag) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_REPAINT_FULL;
    cmd->u.repaint.tag = tag;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_request_snapshot(XaxaRdpSession* sess) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_RECORD_SNAPSHOT;
    enqueue_cmd(sess, cmd);
}

void xaxa_freerdp_set_output_visible(XaxaRdpSession* sess, uint8_t visible) {
    XaxaCmd* cmd = new_cmd(sess);
    if (!cmd) return;
    cmd->kind = CMD_SET_OUTPUT_VISIBLE;
    cmd->u.flag.enabled = visible ? 1 : 0;
    enqueue_cmd(sess, cmd);
    /* Tag 0 is never a pending mirror repaint: it repaints the primary view. */
    if (visible) xaxa_freerdp_request_repaint(sess, 0);
}
