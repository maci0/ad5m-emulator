# Files are listed ahead of their implementation so parallel branches do not
# conflict here; missing ones are skipped.
ad5m_fs = import('fs')
foreach f : [
  # machine and T113-S3 SoC
  'ad5m.c', 't113-soc.c', 't113-ccu.c', 't113-pio.c', 't113-dmac.c',
  't113-sysctl.c', 't113-smhc.c', 't113-misc.c', 't113-usb.c', 't113-emac.c',
  't113-audio.c', 't113-brom.c', 't113-dram.c',
  # display and touch
  't113-de.c', 't113-tcon.c', 't113-iommu.c', 't113-twi.c', 't113-pwm.c',
  'gt911.c', 't113-tpadc.c', 'boot-stage.c', 'boot-logo.c',
  'dram-sample.c', 't113-ve.c',
  # USB stick in the front port, chamber camera
  'usb-stick.c', 'usb-camera.c',
  # N32G455 microcontrollers
  'n32g455-soc.c', 'n32g455-rcc.c', 'n32g455-gpio.c', 'n32g455-usart.c',
  'n32g455-adc.c', 'n32g455-tim.c', 'n32g455-dma.c', 'n32g455-misc.c',
  'n32g455-rom.c', 'n32g455-tick.c',
  # printer plant
  'twin.c', 'plant.c', 'plant-motion.c', 'plant-thermal.c',
  'plant-sensors.c', 'tmc2209.c', 'adxl345.c',
]
  if ad5m_fs.is_file(f)
    arm_common_ss.add(when: 'CONFIG_AD5M', if_true: files(f))
  endif
endforeach
