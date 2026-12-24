package ug.dawa.pharmacy.pos

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.SystemClock
import androidx.core.content.ContextCompat
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Printers plugged into the phone with a USB cable. Only devices that call themselves printers count
 * (USB class 7), so nothing is ever sent to a memory stick or a keyboard.
 *
 * [send] claims the printer, sends one job once and lets go of it. It answers with what is known (the
 * same three outcomes as src/phone_print.rs) and never tries a job again by itself.
 */
class UsbPrinters(private val host: Activity) {
    private class Trouble(val reason: String) : Exception(reason)

    private class Port(val device: UsbDevice, val face: UsbInterface, val out: UsbEndpoint) {
        /** Android's own name for a device changes each time it is plugged in. These numbers do not. */
        val address = String.format(Locale.ROOT, "%04x:%04x", device.vendorId, device.productId)
        /** What the printer calls itself, in the form the page keeps it. */
        val name = device.productName.orEmpty().filterNot(Char::isISOControl).trim().take(60).trim()
            .ifEmpty { "USB printer" }
    }

    private fun manager(): UsbManager {
        if (!host.packageManager.hasSystemFeature(PackageManager.FEATURE_USB_HOST)) throw Trouble("noUsb")
        return host.getSystemService(Context.USB_SERVICE) as? UsbManager ?: throw Trouble("noUsb")
    }

    private fun ports(manager: UsbManager) = manager.deviceList.values.mapNotNull { device ->
        (0 until device.interfaceCount).map(device::getInterface)
            // Protocol 4 is an office printer that takes whole documents, not these bytes.
            .filter { it.interfaceClass == UsbConstants.USB_CLASS_PRINTER && it.interfaceProtocol != 4 }
            .firstNotNullOfOrNull { face ->
                (0 until face.endpointCount).map(face::getEndpoint).firstOrNull {
                    it.type == UsbConstants.USB_ENDPOINT_XFER_BULK &&
                        it.direction == UsbConstants.USB_DIR_OUT
                }?.let { Port(device, face, it) }
            }
    }

    /** `printers`, or the `reason` there is no list. Android needs no permission for the names. */
    fun plugged(): JSObject = try {
        val printers = JSArray()
        ports(manager()).forEach { port ->
            printers.put(JSObject().apply {
                put("name", port.name)
                put("address", port.address)
            })
        }
        JSObject().apply { put("printers", printers) }
    } catch (trouble: Trouble) {
        JSObject().apply { put("reason", trouble.reason) }
    }

    /**
     * Android asks the person once each time a printer is plugged in. The answer counts, not the
     * message that brings it, so nothing another app sends can stand for a yes.
     */
    private fun allowed(manager: UsbManager, device: UsbDevice): Boolean {
        if (manager.hasPermission(device)) return true
        if (!host.hasWindowFocus()) return false
        // Not the screen itself, which Android may close and open again while the question is there.
        val app = host.applicationContext
        val answered = CountDownLatch(1)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) = answered.countDown()
        }
        ContextCompat.registerReceiver(
            app, receiver, IntentFilter(ANSWER), ContextCompat.RECEIVER_NOT_EXPORTED)
        try {
            manager.requestPermission(device, PendingIntent.getBroadcast(
                app, 0, Intent(ANSWER).setPackage(app.packageName), PendingIntent.FLAG_IMMUTABLE))
            answered.await(ASK_S, TimeUnit.SECONDS)
        } finally {
            app.unregisterReceiver(receiver)
        }
        return manager.hasPermission(device)
    }

    fun send(address: String, name: String, bytes: ByteArray): JSObject {
        val (line, port) = try {
            val manager = manager()
            val alike = ports(manager).filter { it.address.equals(address, ignoreCase = true) }
            val same = alike.filter { it.name == name }
            if (same.size > 1) throw Trouble("usbTwins")
            val port = same.firstOrNull()
                ?: throw Trouble(if (alike.isEmpty()) "usbGone" else "usbOther")
            if (!allowed(manager, port.device)) throw Trouble("usbPermission")
            (manager.openDevice(port.device) ?: throw Trouble("usbGone")) to port
        } catch (trouble: Trouble) {
            return report("notSent", trouble.reason)
        } catch (_: Exception) {
            // Pulled out in this very moment. No byte has left the phone yet.
            return report("notSent", "usbGone")
        }
        try {
            if (!line.claimInterface(port.face, true)) return report("notSent", "busy")
            if (port.face.alternateSetting != 0) line.setInterface(port.face)
            val end = SystemClock.elapsedRealtime() + WHOLE_JOB_MS
            var done = 0
            while (done < bytes.size) {
                val now = SystemClock.elapsedRealtime()
                if (now > end) return report("uncertain", "slow")
                // Returns when the printer has taken it. After a failure nobody knows how much it took.
                val sent = line.bulkTransfer(
                    port.out, bytes, done, minOf(CHUNK, bytes.size - done), STALL_MS)
                if (sent <= 0) {
                    val stalled = SystemClock.elapsedRealtime() - now >= STALL_MS
                    return report("uncertain", if (stalled) "stalled" else "lost")
                }
                done += sent
            }
            return report("sent")
        } finally {
            line.releaseInterface(port.face)
            line.close()
        }
    }

    private companion object {
        const val ANSWER = "ug.dawa.pharmacy.pos.USB_ANSWER"
        /** Small, so that a slow printer takes each piece well within [STALL_MS]. */
        const val CHUNK = 1024
        const val STALL_MS = 15_000
        const val ASK_S = 60L
        const val WHOLE_JOB_MS = 12 * 60_000L
    }
}
