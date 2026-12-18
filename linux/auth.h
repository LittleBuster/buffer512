#pragma once
#include <json-c/json.h>

void auth_init(void);
void bridge_authorize(void);
void bridge_signout(void);
void auth_reply(struct json_object *msg);
void auth_cleanup(void);
