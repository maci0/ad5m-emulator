/*
 * Pin-level interface between the N32G455 SoC model and the printer plant.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_AD5M_N32_PINS_H
#define HW_AD5M_N32_PINS_H

/*
 * TYPE_N32G455_SOC exposes named GPIO arrays, indexed by N32_PIN(port, pin):
 *   "pin-out"    SoC drives the pin (output data register, open-drain aware)
 *   "pin-oe"     1 while the pin is configured as an output
 *   "pin-in"     external level seen by the input data register and EXTI
 */
#define N32_PORT_A 0
#define N32_PORT_B 1
#define N32_PORT_C 2
#define N32_PORT_D 3
#define N32_PORT_E 4
#define N32_PORT_F 5
#define N32_PORT_G 6
#define N32_PIN(port, pin) ((port) * 16 + (pin))
#define N32_NUM_PINS (7 * 16)

/*
 * Analog inputs are pulled, not pushed: the ADC calls the source when a
 * conversion ends. Return the pin voltage as a fraction of VREF, 0..1.
 */
typedef double (*N32AnalogSource)(void *opaque, int64_t vtime_ns);

typedef struct DeviceState DeviceState;
void n32g455_set_analog_source(DeviceState *soc, int pin,
                               N32AnalogSource fn, void *opaque);

/*
 * PWM outputs that use a hardware timer channel report duty changes here
 * instead of toggling "pin-out" at the carrier frequency.
 */
typedef void (*N32PwmSink)(void *opaque, int pin, double duty, double hz);
void n32g455_set_pwm_sink(DeviceState *soc, N32PwmSink fn, void *opaque);

#endif
