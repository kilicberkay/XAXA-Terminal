/* Clipboard state across tab switches, against a fake cliprdr channel. Run by the test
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
