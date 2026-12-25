package ug.dawa.pharmacy.pos

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import androidx.core.content.ContextCompat
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.IOException
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

/** How a job ended, in the same three outcomes as src/phone_print.rs. */
internal fun report(outcome: String, reason: String? = null) = JSObject().apply {
    put("outcome", outcome)
    reason?.let { put("reason", it) }
}

/**
 * Bluetooth printers the person has already paired in the phone's own settings. This never searches
 * for devices, so it needs no location or scanning permission.
 *
 * [send] opens a connection, sends one job once and closes it. It answers with what is known
 * (the same three outcomes as src/phone_print.rs) and never tries a job again by itself.
 */
@SuppressLint("MissingPermission") // [ready] checks it first.
class BluetoothPrinters(private val context: Context) {
    private class Trouble(val reason: String) : Exception(reason)

    private fun ready(): BluetoothAdapter {
        val manager = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        val adapter = manager?.adapter ?: throw Trouble("noBluetooth")
        // Before Android 12 the permission is given when the app is installed.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && ContextCompat.checkSelfPermission(
                context, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED
        ) throw Trouble("permission")
        if (!adapter.isEnabled) throw Trouble("bluetoothOff")
        return adapter
    }

    /** Android gives no list at all while Bluetooth is being turned off. */
    private fun paired(adapter: BluetoothAdapter): Set<BluetoothDevice> =
        adapter.bondedDevices ?: throw Trouble("bluetoothOff")

    /** `printers`, or the `reason` there is no list. Devices that call themselves printers first. */
    fun paired(): JSObject = try {
        val printers = JSArray()
        paired(ready())
            .map { it to (it.name?.trim().orEmpty().ifEmpty { it.address }) }
            .sortedWith(compareBy({ (device, _) ->
                device.bluetoothClass?.majorDeviceClass != BluetoothClass.Device.Major.IMAGING
            }, { (_, name) -> name.lowercase() }))
            .forEach { (device, name) ->
                printers.put(JSObject().apply {
                    put("name", name)
                    put("address", device.address)
                })
            }
        JSObject().apply { put("printers", printers) }
    } catch (trouble: Trouble) {
        JSObject().apply { put("reason", trouble.reason) }
    }

    fun send(address: String, bytes: ByteArray): JSObject {
        val device = try {
            paired(ready()).firstOrNull { it.address.equals(address, ignoreCase = true) }
                ?: throw Trouble("notPaired")
        } catch (trouble: Trouble) {
            return report("notSent", trouble.reason)
        }
        val line = Line()
        return try {
            line.connect(device)
            val end = SystemClock.elapsedRealtime() + WHOLE_JOB_MS
            for (from in bytes.indices step CHUNK) {
                if (SystemClock.elapsedRealtime() > end) throw IOException("slow")
                line.write(bytes, from, minOf(CHUNK, bytes.size - from))
            }
            line.finish(bytes.size)
            if (line.lost.get()) report("uncertain", "lost") else report("sent")
        } catch (_: Exception) {
            val reason = if (line.timedOut.get()) "stalled" else "lost"
            if (line.started) report("uncertain", reason) else report("notSent", "unreachable")
        } finally {
            line.close()
        }
    }

    /** One connection. Android's Bluetooth calls have no time limit, so [guard] closes it instead. */
    private class Line {
        @Volatile private var socket: BluetoothSocket? = null
        @Volatile private var closed = false
        /** From the first byte on, some of the job may be on paper. */
        @Volatile var started = false
        val lost = AtomicBoolean()
        val timedOut = AtomicBoolean()
        private val limit = AtomicLong(Long.MAX_VALUE)

        private val guard = thread(name = "bluetooth-print-guard", isDaemon = true) {
            while (!closed) {
                if (SystemClock.elapsedRealtime() > limit.get()) {
                    timedOut.set(true)
                    limit.set(Long.MAX_VALUE)
                    shut()
                }
                SystemClock.sleep(200)
            }
        }

        private fun shut() {
            try { socket?.close() } catch (_: IOException) { }
        }

        private fun within(ms: Long) = limit.set(SystemClock.elapsedRealtime() + ms)

        /** Some printers only take the plain connection. Nothing was sent, so a second try is safe. */
        fun connect(device: BluetoothDevice) {
            within(CONNECT_MS)
            try {
                open(device.createRfcommSocketToServiceRecord(SERIAL))
            } catch (error: IOException) {
                if (timedOut.get()) throw error
                open(device.createInsecureRfcommSocketToServiceRecord(SERIAL))
            }
            val input = socket!!.inputStream
            // Replies are not used. Reading is how a broken connection shows.
            thread(name = "bluetooth-print-reader", isDaemon = true) {
                val reply = ByteArray(256)
                try {
                    while (input.read(reply) >= 0) { }
                } catch (_: IOException) { }
                if (!closed) lost.set(true)
            }
        }

        private fun open(next: BluetoothSocket) {
            shut()
            socket = next
            if (timedOut.get()) throw IOException("late")
            next.connect()
        }

        fun write(bytes: ByteArray, from: Int, count: Int) {
            within(STALL_MS)
            if (lost.get()) throw IOException("lost")
            started = true
            socket!!.outputStream.write(bytes, from, count)
        }

        /** Closing at once would throw away what the phone has not passed on yet. */
        fun finish(size: Int) {
            within(STALL_MS + DRAIN_MS)
            socket!!.outputStream.flush()
            limit.set(Long.MAX_VALUE)
            val until = SystemClock.elapsedRealtime() + minOf(DRAIN_MS, 1_000L + size / 8)
            while (!lost.get() && SystemClock.elapsedRealtime() < until) SystemClock.sleep(50)
        }

        fun close() {
            closed = true
            shut()
            guard.interrupt()
        }
    }

    private companion object {
        /** The serial port profile, which receipt and label printers offer. */
        val SERIAL: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
        const val CHUNK = 512
        const val CONNECT_MS = 15_000L
        const val STALL_MS = 15_000L
        const val DRAIN_MS = 20_000L
        const val WHOLE_JOB_MS = 12 * 60_000L
    }
}
