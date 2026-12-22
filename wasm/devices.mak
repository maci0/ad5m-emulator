# Machines in the browser build. ALLWINNER_H3 brings orangepi-pc, which the
# smoke test and the benchmarks boot.
CONFIG_AD5M=y
CONFIG_ALLWINNER_H3=y
CONFIG_ALLWINNER_R40=y
# target/arm calls it unconditionally; upstream only the virt machine selects it.
CONFIG_ARM_GICV5=y
# t113-soc.c creates clusters, but Kconfig of the machine does not select them.
CONFIG_CPU_CLUSTER=y
