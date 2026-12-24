# Network

The printer has an RJ45 socket: `eth0`, the T113's own Ethernet controller
(`allwinner,sunxi-gmac` at `0x04500000`) with an external 100 Mbit/s PHY on
RMII. The model is `qemu/overlay/hw/arm/ad5m/t113-emac.c`. The Wi-Fi stick of
the printer is not modelled.

## What the stock system does with it

`uImage` and `sunxi.dtb` are the same files in 5.1.9 and 5.2.0. The driver is
built in and the node is enabled.

| Item | Value | Source |
|---|---|---|
| Interrupt | SPI 46 | `sunxi.dtb` |
| Pins | PE0 to PE10, function 8 (`gmac0`), PHY reset PE13, 25 MHz clock from the SoC | `sunxi.dtb` |
| PHY address | none given; the driver takes the first of 32 that answers | `sunxi-gmac.c`, `geth_phy_init` |
| PHY chip | not known. The kernel has no driver for a certain chip and uses the generic one | kernel configuration |
| MAC address | `/etc/MAC`, set by `/etc/init.d/rcS` | root file system |

`rcS` only sets the address. `firmwareExe` does the rest: with the switch
Settings, Network, Ethernet on, it runs `ifconfig eth0 up` and
`udhcpc -i eth0`, and reads `/sys/class/net/eth0/carrier`. **The switch is off by
default** (`ethernetStatus`), so a new image sends nothing until it is turned on.

Services that listen after that, on both root file systems:

| Port | Service |
|---|---|
| TCP 8898 | HTTP interface for slicers, on the address of `eth0` |
| TCP 8899 | G-code lines, no login; also open without a network |
| UDP 48899, 19000 | search for printers; the printer also joins the group 225.0.0.9 |

While the camera is switched on, firmware 5.2.0 and 5.1.9 on the published disks
also have TCP 8080: the pictures, for `GET /?action=stream` only.

## Isolation

The stock firmware calls vendor services. Start it only with
`-nic user,model=emac,restrict=on`, as `scripts/run-native.sh --net` and
`tests/bootchain/network.py` do. Forward ports only from 127.0.0.1:
`hostfwd=tcp:127.0.0.1:8899-:8899`.

The machine connects a network only when the option names the model `emac`. The
network QEMU adds when there is no option at all has a way out, and stays
unconnected.

With `restrict=on` the DHCP answer has no router and no name server, so the
firmware sends nothing beyond its own network. For the proof, `network.py
--route` gives the guest both. Stock root file system, 200 virtual seconds
after login, all packets captured:

| Name asked | Queries | Answers |
|---|---|---|
| `center.voxelshare.com` | 56 | 0 |
| `update.voxelshare.com` | 8 | 0 |
| `ipinfo.io` | 8 | 0 |
| `pool.ntp.org` | 4 | 0 |

No packet went to an address outside `10.0.2.0/24` other than the multicast
group. Only DHCP, ARP and the forwarded connections got answers. In a system
call trace of QEMU the only internet sockets were the two forwards on
127.0.0.1. What the firmware would contact after a successful answer is not
visible this way.

## Model limits

- Without `-nic` or with `-nic none` the device is there and has no link, like a
  socket without a cable.
- The PHY is generic: address 1 and its identifier are ours. Negotiation ends at
  once. PE13 and the clock gate have no effect.
- No pause frames, loopback, or transfer times. Frames move when the driver
  starts the DMA.
- One start handles at most 1024 transmit descriptors, and a frame at most 64
  receive descriptors. The driver has rings of 256. Buffers and descriptors
  outside RAM are refused.

## Tests

`tests/soc/test_emac.py`: registers, MDIO, both DMA directions, filter,
interrupts, migration, and random registers, descriptors and frames.
`tests/bootchain/network.py`: a whole boot with the port in use. With the taps in
its help text it switches Ethernet on and probes TCP 8898 and 8899.
