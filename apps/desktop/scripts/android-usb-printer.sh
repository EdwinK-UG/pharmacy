# A pretend USB printer inside a CI emulator. Runs there as root, never on a phone: it uses the test
# kernel's own USB port (dummy_udc) and keeps every byte the "printer" gets in $dir/paper.
#
#   sh android-usb-printer.sh host    teach this emulator that it has a USB port, then restart Android
#   sh android-usb-printer.sh make    build the printer, not plugged in yet
#   sh android-usb-printer.sh plug | unplug
#   sh android-usb-printer.sh read | stop    take data, or take none (as with the lid open)
set -e
dir=/data/local/tmp/usb-printer
gadget=/config/usb_gadget/dawatill
points=/dev/usb-ffs/dawatill

case $1 in
host)
  # Emulators do not say that they have a USB port, and Android then leaves its USB part out.
  mkdir -p $dir/permissions
  # Some of these are links that lead nowhere, which cp stops at.
  for file in /vendor/etc/permissions/*; do
    if [ -f "$file" ]; then cat "$file" >"$dir/permissions/${file##*/}"; fi
  done
  echo '<permissions><feature name="android.hardware.usb.host" /></permissions>' \
    >$dir/permissions/android.hardware.usb.host.xml
  chmod 755 $dir $dir/permissions
  chmod 644 $dir/permissions/*
  chcon -R u:object_r:vendor_configs_file:s0 $dir/permissions
  # Android itself must see it. Some emulators give this shell a view of the disk of its own.
  if [ "$(readlink /proc/self/ns/mnt)" = "$(readlink /proc/1/ns/mnt)" ]; then
    mount -o bind $dir/permissions /vendor/etc/permissions
  else
    nsenter -t 1 -m -- mount -o bind $dir/permissions /vendor/etc/permissions
  fi
  setprop sys.boot_completed 0
  stop
  start
  ;;
make)
  mkdir -p $gadget/strings/0x409 $gadget/configs/c.1 $gadget/functions/ffs.dawatill $points
  echo 0x1d6b >$gadget/idVendor
  echo 0x0104 >$gadget/idProduct
  echo 'DawaTill' >$gadget/strings/0x409/manufacturer
  echo 'DawaTill test printer' >$gadget/strings/0x409/product
  ln -s $gadget/functions/ffs.dawatill $gadget/configs/c.1/
  mount -t functionfs dawatill $points
  # One printer interface (class 7) with one endpoint for data in each direction, at full speed (64
  # bytes) and at high speed (512), then its name. The kernel wants each part in one piece.
  {
    echo 03000000 42000000 03000000 03000000 03000000
    echo 09040000020701 0201 07050102400000 07058202400000
    echo 09040000020701 0201 07050102000200 07058202000200
  } | tr -d ' \n' | xxd -r -p >$dir/shape
  { echo 02000000 1a000000 01000000 01000000 0904 5072696e74657200; } |
    tr -d ' \n' | xxd -r -p >$dir/names
  # Whoever holds this file open is the printer. It lets go of adb first, or adb would wait for it.
  (
    exec </dev/null >/dev/null 2>&1
    exec 3<>$points/ep0
    cat $dir/shape >&3
    cat $dir/names >&3
    touch $dir/made
    while true; do sleep 1000; done
  ) &
  while [ ! -e $dir/made ]; do sleep 1; done
  : >$dir/paper
  ;;
plug) echo dummy_udc.0 >$gadget/UDC ;;
unplug) echo '' >$gadget/UDC ;;
read)
  # It goes on after this command, also when its terminal closes.
  trap '' HUP
  cat $points/ep1 </dev/null >>$dir/paper 2>/dev/null &
  echo $! >$dir/reader
  ;;
stop) kill "$(cat $dir/reader)" ;;
*) exit 2 ;;
esac
