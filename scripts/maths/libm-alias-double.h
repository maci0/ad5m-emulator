/*
 * For s_cbrt.c of glibc, which includes it after math.h: the function has its
 * public name by itself. It also asks for fpclassify(x) <= FP_ZERO, true for
 * NaN, infinity and zero with the numbers of glibc but not with those of mingw.
 */
#define libm_alias_double(from, to)
#undef fpclassify
#undef FP_ZERO
#define FP_ZERO 0
#define fpclassify(x) (__builtin_isfinite(x) && (x) != 0)
