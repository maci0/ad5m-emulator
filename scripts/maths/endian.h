/* For libm.h of musl. Only Linux has this header; all systems are little-endian. */
#ifdef __linux__
#include_next <endian.h>
/* math.h of glibc declares these names, libm.h others with the same names after
   it includes this file. None of them is used here. */
#define __sin musl_sin
#define __cos musl_cos
#define __tan musl_tan
#define __sinl musl_sinl
#define __cosl musl_cosl
#define __tanl musl_tanl
#else
#define __LITTLE_ENDIAN 1234
#define __BIG_ENDIAN 4321
#define __BYTE_ORDER __LITTLE_ENDIAN
#endif
