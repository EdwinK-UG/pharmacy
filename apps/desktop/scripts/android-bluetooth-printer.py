"""A pretend Bluetooth receipt printer for the Android emulator in CI. Never for a real phone.

It joins the emulator's virtual radio (Bumble, Apache-2.0, installed in CI only), can be paired in
Android's settings, and offers the serial port that receipt printers have. android-bluetooth.mjs
starts it and talks to it in lines: commands in, one JSON line out for each thing that happened.
"""

import asyncio
import base64
import json
import os
import sys
import tempfile

from bumble.core import UUID
from bumble.device import Device, DeviceConfiguration
from bumble.rfcomm import Server, make_service_sdp_records
from bumble.transport import open_transport

NAME = "DawaTill test printer"
ADDRESS = "DA:3A:71:11:00:01"
PRINTER = 0x040680  # Class of device: imaging, printer
SERIAL_PORT = UUID("00001101-0000-1000-8000-00805F9B34FB")
RECORD = 0x00010001


def say(**what):
    print(json.dumps(what), flush=True)


class Printer:
    def __init__(self, device):
        self.device = device
        self.breaks = False

    def on_line(self, line):
        """A connection from the phone. All of its bytes are one job."""
        connection = line.multiplexer.l2cap_channel.connection
        job = bytearray()
        done = False
        answer = line.on_disc_frame

        def finish(*_):
            nonlocal done
            if not done:
                done = True
                say(job=base64.b64encode(bytes(job)).decode())

        def on_data(part):
            job.extend(part)
            if self.breaks and not done:
                finish()
                asyncio.create_task(connection.disconnect())

        def on_close(frame):
            answer(frame)
            finish()

        line.on_disc_frame = on_close
        connection.on(connection.EVENT_DISCONNECTION, finish)
        line.sink = on_data
        say(connected=True)

    async def obey(self, command):
        if command in ("break", "steady"):
            self.breaks = command == "break"
        elif command == "off":  # Out of range or without power: nothing answers any more.
            await self.device.set_discoverable(False)
            await self.device.set_connectable(False)
            for connection in list(self.device.connections.values()):
                await connection.disconnect()
        elif command == "on":
            await self.device.set_connectable(True)
        say(did=command)


async def main():
    keys = os.path.join(tempfile.mkdtemp(), "keys.json")
    async with await open_transport(f"android-netsim:name=printer,address={ADDRESS}") as radio:
        device = Device.from_config_with_hci(
            DeviceConfiguration(
                name=NAME,
                class_of_device=PRINTER,
                classic_enabled=True,
                le_enabled=False,
                keystore=f"JsonKeyStore:{keys}",
            ),
            radio.source,
            radio.sink,
        )
        printer = Printer(device)
        channel = Server(device).listen(printer.on_line)
        device.sdp_service_records = {
            RECORD: make_service_sdp_records(RECORD, channel, SERIAL_PORT)
        }
        await device.power_on()
        await device.set_discoverable(True)
        await device.set_connectable(True)
        say(ready=NAME)

        lines = asyncio.StreamReader()
        await asyncio.get_running_loop().connect_read_pipe(
            lambda: asyncio.StreamReaderProtocol(lines), sys.stdin
        )
        while line := await lines.readline():
            await printer.obey(line.decode().strip())


asyncio.run(main())
