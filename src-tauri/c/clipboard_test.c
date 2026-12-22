/* Clipboard state across tab switches, against a fake cliprdr channel, and two frame checks. Run by the test
 * c_bridge_keeps_the_clipboard_text_across_a_tab_switch in rdp_freerdp.rs. */
#include "freerdp_bridge.c"

#include <stdio.h>

static int announced;
static int answered;

static UINT fake_format_list(CliprdrClientContext* clip, const CLIPRDR_FORMAT_LIST* list) {
    (void)clip;
    (void)list;
    announced++;
    return CHANNEL_RC_OK;
}

static UINT fake_data_response(CliprdrClientContext* clip, const CLIPRDR_FORMAT_DATA_RESPONSE* resp) {
    (void)clip;
    answered = resp->common.msgFlags == CB_RESPONSE_OK;
    return CHANNEL_RC_OK;
}

static int server_can_fetch(CliprdrClientContext* clip) {
    CLIPRDR_FORMAT_DATA_REQUEST req = { 0 };
    req.requestedFormatId = XAXA_CF_UNICODETEXT;
    answered = 0;
    (void)xaxa_clip_server_format_data_request(clip, &req);
    return answered;
}

#define CHECK(cond) \
    do { \
        if (!(cond)) { \
            fprintf(stderr, "line %d: %s\n", __LINE__, #cond); \
            return 1; \
        } \
    } while (0)

static int stats_reports;

#ifdef XAXA_HAS_AVCODEC
static int yuv_rects;

static void count_yuv444(
    void* userdata, uint16_t x, uint16_t y, uint16_t w, uint16_t h,
    const uint8_t* yp, uint32_t ys, const uint8_t* up, uint32_t us, const uint8_t* vp, uint32_t vs
) {
    (void)userdata; (void)x; (void)y; (void)w; (void)h;
    (void)yp; (void)ys; (void)up; (void)us; (void)vp; (void)vs;
    yuv_rects++;
}

#endif

static void count_stats(void* userdata, uint32_t fps, uint64_t bps, const char* codec, uint8_t hw) {
    (void)userdata; (void)fps; (void)bps; (void)codec; (void)hw;
    stats_reports++;
}

#ifdef XAXA_HAS_AVCODEC
/* The second (chroma) part of an AVC444 frame repeats no rectangle of the first. */
static int check_yuv444_repeats(XaxaRdpContext* xctx) {
    static uint8_t plane[64 * 64];
    XaxaYuvSurface ys = { 0 };
    gdiGfxSurface gsurf = { 0 };
    ys.yuv444_w = ys.yuv444_h = 64;
    gsurf.mappedWidth = gsurf.mappedHeight = 64;
    for (int i = 0; i < 3; ++i) {
        ys.yuv444[i] = plane;
        ys.yuv444_stride[i] = 64;
    }
    RECTANGLE_16 luma[] = { { 0, 0, 32, 32 }, { 32, 32, 64, 64 } };
    RECTANGLE_16 chroma[] = { { 0, 0, 32, 32 }, { 40, 40, 48, 48 }, { 0, 16, 32, 48 } };
    RDPGFX_H264_METABLOCK first = { 0 }, second = { 0 };
    first.regionRects = luma;
    first.numRegionRects = 2;
    second.regionRects = chroma;
    second.numRegionRects = 3;
    xctx->callbacks.on_yuv444_rect = count_yuv444;
    emit_yuv444_rects_for_surface(xctx, &gsurf, &ys, &first, NULL);
    CHECK(yuv_rects == 2);
    emit_yuv444_rects_for_surface(xctx, &gsurf, &ys, &second, &first);
    CHECK(yuv_rects == 3);
    return 0;
}

#endif

/* An idle session reports so once, and again to a view that was just attached. */
static int check_idle_stats(XaxaRdpContext* xctx) {
    xctx->callbacks.on_stats = count_stats;
    for (int i = 0; i < 3; ++i) {
        xctx->stats_last_tick_ms = GetTickCount64() - 1500;
        maybe_emit_stats(xctx);
    }
    CHECK(stats_reports == 1);
    xctx->stats_wire_bytes = 5000;
    xctx->stats_last_tick_ms = GetTickCount64() - 1500;
    maybe_emit_stats(xctx);
    CHECK(stats_reports == 2);
    return 0;
}

int main(void) {
    XaxaRdpConfig cfg = { 0 };
    cfg.host = "127.0.0.1";
    cfg.username = "testuser";
    cfg.password = "testpass";
    cfg.width = 800;
    cfg.height = 600;
    cfg.clipboard = 1;
    XaxaRdpCallbacks cbs = { 0 };
    XaxaRdpSession* sess = xaxa_freerdp_new(&cfg, &cbs);
    CHECK(sess);
    XaxaRdpContext* xctx = (XaxaRdpContext*)sess->instance->context;
#ifdef XAXA_HAS_AVCODEC
    CHECK(check_yuv444_repeats(xctx) == 0);
#endif
    CHECK(check_idle_stats(xctx) == 0);
    CliprdrClientContext clip = { 0 };
    clip.custom = xctx;
    clip.ClientFormatList = fake_format_list;
    clip.ClientFormatDataResponse = fake_data_response;
    xctx->cliprdr = &clip;
    xctx->clip_ready = 1;

    xaxa_freerdp_clipboard_send(sess, "one", 3);
    drain_commands(xctx);
    CHECK(announced == 1 && server_can_fetch(&clip));

    /* Off: out of the server's reach. On again: back without a new announcement. */
    xaxa_freerdp_set_clipboard_enabled(sess, 0);
    drain_commands(xctx);
    CHECK(!server_can_fetch(&clip));
    xaxa_freerdp_set_clipboard_enabled(sess, 0);
    drain_commands(xctx);
    CHECK(!server_can_fetch(&clip));
    xaxa_freerdp_set_clipboard_enabled(sess, 1);
    drain_commands(xctx);
    CHECK(announced == 1 && server_can_fetch(&clip) && server_can_fetch(&clip));

    /* Text the user sends while the sync is off can be fetched once. */
    xaxa_freerdp_set_clipboard_enabled(sess, 0);
    xaxa_freerdp_clipboard_send(sess, "two", 3);
    drain_commands(xctx);
    CHECK(announced == 2 && server_can_fetch(&clip) && !server_can_fetch(&clip));

    /* Closed while text is held back: it is freed with the session. */
    xaxa_freerdp_clipboard_send(sess, "three", 5);
    xaxa_freerdp_set_clipboard_enabled(sess, 0);
    drain_commands(xctx);
    CHECK(!server_can_fetch(&clip));
    xctx->cliprdr = NULL;
    xaxa_freerdp_free(sess);
    return 0;
}
