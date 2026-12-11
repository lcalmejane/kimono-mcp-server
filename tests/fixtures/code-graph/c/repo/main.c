#include <stdio.h>
#include "util.h"
#include "lib/math.h"
#include "missing.h"
#include ".private/secret.h"

/* Build notes: docs/build.md */
static const char *CONFIG = "assets/config.ini";

int main(void) {
    printf("%d %s\n", add(1, square(2)), CONFIG);
    return 0;
}
