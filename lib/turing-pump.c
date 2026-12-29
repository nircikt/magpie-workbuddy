/* turing-pump: macOS only. The WorkBuddy app's Turing Shield module hands its
 * answer back on the process's main CFRunLoop, which Node's default loop
 * never runs, so a call from a plain Node process waits out its own timeout.
 * This tiny addon exposes pump(), which turns that loop for a moment; the
 * worker calls it repeatedly while it waits (lib/device-token-worker.cjs).
 *
 * It is built on the machine that needs it, from this source, by
 * scripts/build-turing-pump.sh (clang + CoreFoundation), and is not shipped
 * as a binary. Without it macOS stays on the fail-closed path: no token, no
 * header, requests unchanged.
 */

#include <CoreFoundation/CoreFoundation.h>
#include <stddef.h>

typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);

extern int napi_create_function(napi_env, const char *, size_t, napi_callback, void *, napi_value *);
extern int napi_set_named_property(napi_env, napi_value, const char *, napi_value);
extern int napi_get_undefined(napi_env, napi_value *);
extern int napi_create_string_utf8(napi_env, const char *, size_t, napi_value *);

#define PUMP_SECONDS 0.02

static napi_value turn(napi_env env, napi_callback_info info) {
    (void)info;
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, PUMP_SECONDS, false);
    napi_value nothing = NULL;
    napi_get_undefined(env, &nothing);
    return nothing;
}

__attribute__((visibility("default")))
napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    napi_value fn = NULL;
    napi_value tag = NULL;
    napi_create_function(env, "pump", 4, turn, NULL, &fn);
    napi_set_named_property(env, exports, "pump", fn);
    napi_create_string_utf8(env, "cf", 2, &tag);
    napi_set_named_property(env, exports, "loop", tag);
    return exports;
}
