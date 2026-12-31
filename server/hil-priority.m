#import <Foundation/Foundation.h>
#include <node_api.h>
#include <pthread/qos.h>

// Called on the dedicated control thread, never on the HTTP thread.
static _Thread_local void *activity;
static _Thread_local qos_class_t previous;
static _Thread_local int relative;

static void releaseActivity(void *unused) {
    if (!activity) return;
    @autoreleasepool {
        [[NSProcessInfo processInfo] endActivity:(__bridge_transfer id)activity];
        activity = NULL;
        pthread_set_qos_class_self_np(previous, relative);
    }
}

static napi_value setActive(napi_env env, napi_callback_info info) {
    napi_value arg;
    size_t count = 1;
    bool active = false;
    napi_get_cb_info(env, info, &count, &arg, NULL, NULL);
    if (count) napi_get_value_bool(env, arg, &active);
    if (!active) releaseActivity(NULL);
    else if (!activity) {
        @autoreleasepool {
            previous = qos_class_self(&relative);
            if (pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0)) {
                napi_throw_error(env, NULL, "无法设置 HIL 控制线程 QoS");
                return NULL;
            }
            activity = (__bridge_retained void *)[[NSProcessInfo processInfo]
                beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical
                reason:@"RailLab TRDP 30 ms control loop"];
        }
    }
    return NULL;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_value fn;
    napi_add_env_cleanup_hook(env, releaseActivity, NULL);
    napi_create_function(env, "setActive", NAPI_AUTO_LENGTH, setActive, NULL, &fn);
    return fn;
}
NAPI_MODULE(rail_priority, init)
