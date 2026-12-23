#ifndef XAXA_FREERDP_BRIDGE_H
#define XAXA_FREERDP_BRIDGE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct XaxaRdpSession XaxaRdpSession;

/* Connect status codes returned by xaxa_freerdp_connect */
#define XAXA_RDP_OK             0
#define XAXA_RDP_AUTH_FAILED    1
#define XAXA_RDP_CERT_UNTRUSTED 2
#define XAXA_RDP_ERROR          3
#define XAXA_RDP_GATEWAY_CERT   4  /* the RD Gateway certificate is not trusted by the system CA store */

/* Cursor event kinds */
#define XAXA_CURSOR_DEFAULT 0
#define XAXA_CURSOR_HIDDEN  1
#define XAXA_CURSOR_BITMAP  2

/* Quality presets */
#define XAXA_QUALITY_BALANCED 0
#define XAXA_QUALITY_LAN      1
#define XAXA_QUALITY_LOW      2

typedef struct {
    int32_t left;
    int32_t top;
    uint32_t width;
    uint32_t height;
    uint32_t scale_factor;       /* 100..500, 0 = default */
    uint8_t is_primary;          /* 0 or 1 */
} XaxaRdpMonitor;

typedef struct {
    const char* host;
    uint16_t port;
    const char* username;
    const char* password;
    const char* domain;          /* nullable */
    const char* pinned_cert_fp;  /* nullable; uppercase AA:BB:... SHA-256 */
    const char* shared_folder;   /* nullable; local path mapped as XAXA drive */
    uint32_t width;
    uint32_t height;
    uint32_t scale_factor;       /* 100..500, 0 = default (100) */
    uint32_t keyboard_layout;    /* 0 = default */
    uint8_t quality;             /* XAXA_QUALITY_* */
    uint8_t clipboard;           /* 0 or 1 */
    uint8_t audio;               /* 0 or 1 */
    uint8_t microphone;          /* 0 or 1 */
    uint8_t enable_server_pointer; /* 0 or 1 */
    uint8_t gpu_video;           /* 1: own RDPGFX H.264 -> YUV path; 0: FreeRDP gdi composes (stable) */
    uint8_t security_tls;        /* offer TLS security (plain RDP security is never offered) */
    uint8_t security_nla;        /* offer NLA (CredSSP); both 0 is treated as both 1 */
    uint8_t legacy_tls;          /* 1: TLS security level 0 for old servers (Windows 7 / 2008) */
    const char* gateway_host;    /* nullable: RD Gateway, HTTP or RPC transport picked automatically */
    uint16_t gateway_port;       /* 0 = 443 */
    const char* start_program;   /* nullable: alternate shell */
    const char* load_balance_info; /* nullable */
    const XaxaRdpMonitor* monitors; /* nullable: monitor layout sent at connect (TS_UD_CS_MONITOR) */
    uint32_t monitor_count;      /* used when 2..16 */
    uint8_t printers;            /* 0 or 1 */
    uint8_t smartcards;          /* 0 or 1 */
    uint8_t admin_session;       /* 0 or 1: console session */
} XaxaRdpConfig;

typedef struct {
    uint16_t x;
    uint16_t y;
    uint16_t w;
    uint16_t h;
} XaxaRdpDirtyRect;

typedef struct {
    void* userdata;
    void (*on_paint_batch)(
        void* userdata,
        const uint8_t* fb_base,
        uint32_t stride,
        const XaxaRdpDirtyRect* rects,
        size_t count
    );
    void (*on_yuv420_rect)(
        void* userdata,
        uint16_t x,
        uint16_t y,
        uint16_t w,
        uint16_t h,
        const uint8_t* y_plane,
        uint32_t y_stride,
        const uint8_t* u_plane,
        uint32_t u_stride,
        const uint8_t* v_plane,
        uint32_t v_stride
    );
    void (*on_yuv444_rect)(
        void* userdata,
        uint16_t x,
        uint16_t y,
        uint16_t w,
        uint16_t h,
        const uint8_t* y_plane,
        uint32_t y_stride,
        const uint8_t* u_plane,
        uint32_t u_stride,
        const uint8_t* v_plane,
        uint32_t v_stride
    );
    void (*on_copy_rect)(
        void* userdata,
        uint16_t dst_x,
        uint16_t dst_y,
        uint16_t w,
        uint16_t h,
        uint16_t src_x,
        uint16_t src_y
    );
    void (*on_repaint)(
        void* userdata,
        uint64_t tag,
        uint16_t width,
        uint16_t height,
        const uint8_t* fb_base,
        uint32_t stride
    );
    void (*on_snapshot)(
        void* userdata,
        uint16_t width,
        uint16_t height,
        const uint8_t* fb_base,
        uint32_t stride
    );
    void (*on_resize)(void* userdata, uint16_t width, uint16_t height);
    void (*on_cursor)(
        void* userdata,
        uint8_t kind,
        uint16_t width,
        uint16_t height,
        uint16_t hotspot_x,
        uint16_t hotspot_y,
        const uint8_t* rgba_data,
        size_t rgba_len
    );
    void (*on_clipboard_text)(void* userdata, const char* utf8, size_t len);
    void (*on_clipboard_image)(void* userdata, uint8_t is_png, const uint8_t* data, size_t len);
    void (*on_capabilities)(void* userdata, uint8_t display_control, uint8_t clipboard);
    void (*on_stats)(
        void* userdata,
        uint32_t fps,
        uint64_t wire_bytes_per_sec,
        const char* codec,
        uint8_t hw_decode
    );
} XaxaRdpCallbacks;

typedef struct {
    int32_t status;              /* XAXA_RDP_* */
    uint16_t width;
    uint16_t height;
    uint32_t error_code;
    char error_msg[256];
    char cert_fp[128];           /* uppercase colon-separated SHA-256 */
    uint8_t cert_is_changed;     /* 1 if mismatch against pinned cert */
} XaxaRdpConnectOut;

XaxaRdpSession* xaxa_freerdp_new(const XaxaRdpConfig* cfg, const XaxaRdpCallbacks* cbs);

/* Blocks while establishing the RDP handshake. Returns XAXA_RDP_*. */
int32_t xaxa_freerdp_connect(XaxaRdpSession* sess, XaxaRdpConnectOut* out);

/* Runs the active FreeRDP event loop on the calling thread until disconnect or stop. */
void xaxa_freerdp_run_loop(
    XaxaRdpSession* sess,
    uint32_t* out_error_code,
    char* out_error_msg,
    size_t out_error_msg_cap
);

/* Thread-safe: wakes the session loop and requests an orderly disconnect. */
void xaxa_freerdp_request_stop(XaxaRdpSession* sess);

/* Must be called only after xaxa_freerdp_run_loop returns (or if connect failed). */
void xaxa_freerdp_free(XaxaRdpSession* sess);

/* Thread-safe command enqueue APIs (executed on the FreeRDP session thread). */
int32_t xaxa_freerdp_pending_commands(XaxaRdpSession* sess);
void xaxa_freerdp_send_pointer(
    XaxaRdpSession* sess,
    uint16_t x,
    uint16_t y,
    uint8_t buttons,
    int16_t wheel_delta,
    int16_t wheel_x
);
void xaxa_freerdp_send_key(XaxaRdpSession* sess, uint8_t scancode, uint8_t extended, uint8_t down);
void xaxa_freerdp_send_unicode(XaxaRdpSession* sess, uint16_t code_unit, uint8_t down);
void xaxa_freerdp_sync_locks(
    XaxaRdpSession* sess,
    uint8_t scroll_lock,
    uint8_t num_lock,
    uint8_t caps_lock
);
void xaxa_freerdp_release_all(XaxaRdpSession* sess);
void xaxa_freerdp_resize(
    XaxaRdpSession* sess,
    uint32_t width,
    uint32_t height,
    uint32_t scale_factor
);
void xaxa_freerdp_set_monitors(
    XaxaRdpSession* sess,
    const XaxaRdpMonitor* monitors,
    size_t count
);
void xaxa_freerdp_clipboard_send(XaxaRdpSession* sess, const char* utf8, size_t len);
/* leaving: the tab was left; the answer to a text request that is already open is still delivered for a moment. */
void xaxa_freerdp_set_clipboard_enabled(XaxaRdpSession* sess, uint8_t enabled, uint8_t leaving);
/* Asks for text the server copied while the sync was off, if there is any. */
void xaxa_freerdp_fetch_missed_clipboard(XaxaRdpSession* sess);
void xaxa_freerdp_set_audio_muted(XaxaRdpSession* sess, uint8_t muted);
void xaxa_freerdp_request_repaint(XaxaRdpSession* sess, uint64_t tag);
void xaxa_freerdp_request_snapshot(XaxaRdpSession* sess);
/* Suppress Output PDU (MS-RDPBCGR 2.2.11.3): 0 stops server updates, 1 resumes them and repaints. */
void xaxa_freerdp_set_output_visible(XaxaRdpSession* sess, uint8_t visible);

#ifdef __cplusplus
}
#endif

#endif /* XAXA_FREERDP_BRIDGE_H */
