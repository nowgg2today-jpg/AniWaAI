#include <jni.h>
#include <string>
#include <cstdlib>
#include <cstring>
#include "node.h"

extern "C" jint JNICALL
Java_com_rexizz_aniwa_NodeService_startNodeWithArguments(
        JNIEnv *env,
        jobject /* this */,
        jobjectArray arguments) {

    jsize argument_count = env->GetArrayLength(arguments);
    int c_arguments_size = 0;

    for (int i = 0; i < argument_count; i++) {
        jstring arg = (jstring) env->GetObjectArrayElement(arguments, i);
        const char *str = env->GetStringUTFChars(arg, nullptr);
        c_arguments_size += strlen(str) + 1;
        env->ReleaseStringUTFChars(arg, str);
    }

    char *args_buffer = (char *) calloc(c_arguments_size, sizeof(char));
    char **argv = (char **) calloc(argument_count, sizeof(char *));
    char *current_args_position = args_buffer;

    for (int i = 0; i < argument_count; i++) {
        jstring arg = (jstring) env->GetObjectArrayElement(arguments, i);
        const char *current_argument = env->GetStringUTFChars(arg, nullptr);
        size_t len = strlen(current_argument);
        memcpy(current_args_position, current_argument, len);
        current_args_position[len] = '\0';
        argv[i] = current_args_position;
        current_args_position += len + 1;
        env->ReleaseStringUTFChars(arg, current_argument);
    }

    int node_result = node::Start(argument_count, argv);
    free(argv);
    free(args_buffer);
    return jint(node_result);
}
