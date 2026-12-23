package ug.dawa.pharmacy.pos

import android.app.ActivityManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.os.Process
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** The till's end of [VoiceService]: whether this phone can run it, and one call at a time to it. */
class VoiceLine(private val context: Context) {
    private var door: CompletableFuture<IBinder>? = null
    private var calls = 0
    private var away = false
    private val clock = Handler(Looper.getMainLooper())
    private val leave = Runnable { synchronized(this) { if (away && calls == 0) hangUp() } }
    /** The engine answered since it started, so it already has the memory it needs. */
    @Volatile private var warm = false

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, service: IBinder) {
            synchronized(this@VoiceLine) { door?.complete(service) }
        }

        // Android ended it, or it failed. The next call starts a new one.
        override fun onServiceDisconnected(name: ComponentName) = hangUp()
        override fun onBindingDied(name: ComponentName) = hangUp()
    }

    /** Why Voice Sale cannot run here, as one of the words in pos/phone-voice.ts, or null. */
    fun problem(): String? {
        if (!Process.is64Bit()) return "processor"
        try {
            context.assets.openFd(VoiceService.MODEL).close()
        } catch (_: IOException) {
            return "missing"
        }
        val memory = ActivityManager.MemoryInfo()
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        manager.getMemoryInfo(memory)
        if (manager.isLowRamDevice || memory.totalMem < SMALLEST_PHONE) return "smallPhone"
        if (!warm && (memory.lowMemory || memory.availMem - memory.threshold < NEEDED)) return "busyPhone"
        return null
    }

    @Synchronized
    private fun hangUp() {
        if (door == null) return
        door = null
        warm = false
        try {
            context.unbindService(connection)
        } catch (_: IllegalArgumentException) {
            // Already gone.
        }
    }

    @Synchronized
    private fun connect(): CompletableFuture<IBinder> {
        calls++
        door?.let { return it }
        val next = CompletableFuture<IBinder>()
        door = next
        // Android rates the engine just below the till: it runs at normal speed and goes first.
        if (!context.bindService(Intent(context, VoiceService::class.java), connection,
                Context.BIND_AUTO_CREATE)) next.completeExceptionally(IOException("not started"))
        return next
    }

    /** The till went to the background. An order that is being read may finish: it is many calls. */
    @Synchronized
    fun rest() {
        away = true
        leaveSoon()
    }

    @Synchronized
    fun wake() {
        away = false
        clock.removeCallbacks(leave)
    }

    private fun leaveSoon() {
        clock.removeCallbacks(leave)
        clock.postDelayed(leave, LINGER_MS)
    }

    @Synchronized
    private fun done() {
        calls--
        if (away && calls == 0) leaveSoon()
    }

    /** Not on the main thread. Throws when the engine could not start or stopped half way. */
    fun ask(path: String, hint: String, body: ByteArray): ByteArray {
        try {
            val service = connect().get(START_SECONDS, TimeUnit.SECONDS)
            val (mine, theirs) = ParcelFileDescriptor.createReliableSocketPair()
            mine.use {
                theirs.use {
                    val data = Parcel.obtain()
                    try {
                        data.writeFileDescriptor(theirs.fileDescriptor)
                        check(service.transact(VoiceService.CALL, data, null, IBinder.FLAG_ONEWAY))
                    } finally {
                        data.recycle()
                    }
                }
                val output = DataOutputStream(FileOutputStream(mine.fileDescriptor).buffered())
                for (part in listOf(path.toByteArray(), hint.toByteArray(), body)) {
                    output.writeInt(part.size)
                    output.write(part)
                }
                output.flush()
                val input = DataInputStream(FileInputStream(mine.fileDescriptor).buffered())
                return ByteArray(input.readInt()).also { input.readFully(it) }.also { warm = true }
            }
        } catch (error: Exception) {
            hangUp()
            throw error
        } finally {
            done()
        }
    }

    private companion object {
        /** A phone sold with 3 GB shows a little less. The engine was measured at about 350 MB. */
        const val SMALLEST_PHONE = 2_500_000_000L
        const val NEEDED = 450_000_000L
        const val START_SECONDS = 20L
        const val LINGER_MS = 8_000L
    }
}
