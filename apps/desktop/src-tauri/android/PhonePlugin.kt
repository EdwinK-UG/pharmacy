package ug.dawa.pharmacy.pos

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.pdf.PdfDocument
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.print.PagePdf
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintManager
import androidx.core.content.FileProvider
import java.util.UUID
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Base64
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.security.KeyStore
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class ReceiptArgs {
    lateinit var blocks: Array<String>
}

@InvokeArg
class ShareArgs {
    lateinit var ticket: String
}

@InvokeArg
class PageArgs {
    lateinit var name: String
    var secret = false
}

@InvokeArg
class FileArgs {
    lateinit var name: String
    lateinit var data: String
}

@InvokeArg
class PrintArgs {
    lateinit var address: String
    lateinit var data: String
    /** USB only. */
    var name: String = ""
}

@InvokeArg
class VoiceArgs {
    lateinit var path: String
    var hint = ""
    var data = ""
}

@InvokeArg
class StoreArgs {
    lateinit var name: String
    lateinit var action: String
    var value: String? = null
}

/**
 * Oldest WebView (Chrome version) that can run the page, and the oldest that can do all of it: from
 * 97 on the page may run the barcode and photo readers under this app's content rules.
 */
private const val BLOCKED = 83
private const val COMPLETE = 97
/** The longest a document may take to become a PDF. */
private const val PREPARE_MS = 60_000L
/** How long after the last byte of a PDF the WebView may take to say that it is done. */
private const val DONE_S = 10L

// Only the Rust shell has access to this plugin. The page has no plugin permissions for it.
@TauriPlugin(permissions = [
    Permission(strings = [Manifest.permission.BLUETOOTH_CONNECT], alias = "bluetooth"),
    Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone")
])
class PhonePlugin(private val host: Activity) : Plugin(host) {
    private val worker = Executors.newSingleThreadExecutor()
    // A printer can take minutes over a job. Nothing else may wait for it.
    private val printing = Executors.newCachedThreadPool()
    private val bluetooth = BluetoothPrinters(host.applicationContext)
    private val voice = VoiceLine(host.applicationContext)
    private val usb = UsbPrinters(host)
    private lateinit var page: WebView
    private val alias = "dawa.phone.v1"

    private val receipts = File(host.cacheDir, "receipts")
    // Only a ticket for this activity's most recent PDF can open the chooser, once.
    private var pending: Pair<String, File>? = null
    private fun purgeReceipts() {
        val cutoff = System.currentTimeMillis() - 60 * 60 * 1000L
        receipts.listFiles()?.forEach { if (it.lastModified() < cutoff) it.delete() }
    }

    /**
     * The page runs in the phone's Android System WebView, which has its own version and its own
     * updates. Below [BLOCKED] the page cannot start and would stay blank. From there to [COMPLETE]
     * it sells, but the camera cannot read barcodes and some screens are less tidy. This is a native window, so it shows either way.
     */
    private fun checkWebView(webView: WebView) {
        val found = Regex("Chrome/(\\d+)").find(webView.settings.userAgentString)
            ?.groupValues?.get(1)?.toIntOrNull() ?: return
        if (found >= COMPLETE) return
        val provider = WebViewCompat.getCurrentWebViewPackage(host)
        val name = provider?.applicationInfo?.loadLabel(host.packageManager)?.toString()
            ?: "Android System WebView"
        val app = host.applicationInfo.loadLabel(host.packageManager)
        val blocked = found < BLOCKED
        val dialog = AlertDialog.Builder(host)
            .setTitle("Update $name")
            .setMessage(
                (if (blocked) "$app cannot open on this phone yet. " else
                    "$app cannot read barcodes with this phone's camera yet, and may not look " +
                        "right. Selling works. ") +
                    "It uses $name, and this phone has version $found. " +
                    "Update $name in the Play Store, then open $app again. Your records are kept.")
            .setCancelable(false)
            .setPositiveButton("Open Play Store", null)
            .setNegativeButton(if (blocked) "Close" else "Continue") { window, _ ->
                window.dismiss()
                if (blocked) host.finishAndRemoveTask()
            }
            .create()
        dialog.show()
        // Set here so the window stays open while the person is in the Play Store.
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val id = provider?.packageName ?: "com.google.android.webview"
            for (address in listOf("market://details?id=$id",
                "https://play.google.com/store/apps/details?id=$id")) {
                try {
                    host.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(address)))
                    break
                } catch (_: android.content.ActivityNotFoundException) {
                    // No Play Store on this phone: the web page, then nothing.
                }
            }
        }
    }

    override fun load(webView: WebView) {
        page = webView
        worker.execute { purgeReceipts() }
        host.runOnUiThread {
            checkWebView(webView)
            // Resize the actual WebView on edge-to-edge Android, including landscape cutouts.
            val content = host.findViewById<android.view.View>(android.R.id.content)
            ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
                val types = WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
                val edges = insets.getInsets(types)
                view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
                WindowInsetsCompat.CONSUMED
            }
            ViewCompat.requestApplyInsets(content)
            (host as AppCompatActivity).onBackPressedDispatcher.addCallback(host,
                object : OnBackPressedCallback(true) {
                    override fun handleOnBackPressed() {
                        webView.evaluateJavascript(
                            "window.dispatchEvent(new Event('dawa-back',{cancelable:true}))"
                        ) { unhandled ->
                            if (unhandled == "true") host.moveTaskToBack(true)
                        }
                    }
                })
        }
    }

    private fun key(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = store.getKey(alias, null)
        if (existing != null) return existing as SecretKey
        check(create && !store.containsAlias(alias))
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build())
        return generator.generateKey()
    }

    // Each complete value is one authenticated, atomically replaced file. The name is bound to
    // the ciphertext. Android generates a new 12-byte IV for every write.
    private fun access(args: StoreArgs): JSObject {
        require(args.name in setOf("dawa.device.key.v1", "dawa.sync.v1", "dawa.backup.keyset.v1",
            "dawa.backup.drive.link.v1", "dawa.sync.joining.v1", "dawa.sync.eraseAndJoin",
            "dawa.start-over.v1", "smtp-password"))
        val file = AtomicFile(File(host.noBackupFilesDir, args.name))
        val result = JSObject()
        if (args.action == "delete") {
            file.delete()
            check(!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists())
            return result
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        val name = args.name.toByteArray()
        when (args.action) {
            "read" -> {
                val bytes = try { file.readFully() } catch (error: java.io.FileNotFoundException) {
                    if (file.baseFile.exists() || File(file.baseFile.path + ".bak").exists()) throw error
                    // Check the Keystore even on the first launch, before setup or a join.
                    key(true)
                    return result
                }
                require(bytes.size >= 28)
                cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, bytes, 0, 12))
                cipher.updateAAD(name)
                result.put("value", String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
            }
            "write" -> {
                val plain = requireNotNull(args.value).toByteArray()
                require(plain.size <= 65536)
                cipher.init(Cipher.ENCRYPT_MODE, key(true))
                cipher.updateAAD(name)
                val encrypted = cipher.doFinal(plain)
                require(cipher.iv.size == 12)
                val output = file.startWrite()
                try {
                    output.write(cipher.iv)
                    output.write(encrypted)
                    file.finishWrite(output)
                } catch (error: Exception) {
                    file.failWrite(output)
                    throw error
                }
                check(file.readFully().contentEquals(cipher.iv + encrypted))
            }
            else -> error("Unknown store action")
        }
        return result
    }

    // Same columns as the receipt preview. Keep dose slips together when they fit a page.
    private fun renderReceipt(blocks: Array<String>, file: File) {
        val ink = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            typeface = Typeface.MONOSPACE
            textSize = 12f
        }
        val rows = 40
        val width = 324f
        val pdf = PdfDocument()
        try {
            var number = 0
            fun newPage() = pdf.startPage(PdfDocument.PageInfo.Builder(360, 640, ++number).create())
            var page = newPage()
            var row = 0
            try {
                for (block in blocks) {
                    val lines = block.lines()
                    if (row > 0) row = if (row + 1 + lines.size > rows) rows else row + 1
                    for (line in lines) {
                        if (row >= rows) {
                            pdf.finishPage(page)
                            page = newPage()
                            row = 0
                        }
                        ink.textScaleX = 1f
                        val length = ink.measureText(line)
                        if (length > width) ink.textScaleX = width / length
                        page.canvas.drawText(line, 18f, 31f + row * 15f, ink)
                        row++
                    }
                }
            } finally {
                pdf.finishPage(page)
            }
            file.outputStream().use { pdf.writeTo(it) }
        } finally {
            pdf.close()
        }
    }

    @Command
    fun prepareReceipt(invoke: Invoke) {
        worker.execute {
            var output: File? = null
            try {
                val blocks = invoke.parseArgs(ReceiptArgs::class.java).blocks
                pending?.second?.delete()
                pending = null
                purgeReceipts()
                check(receipts.isDirectory || receipts.mkdirs())
                output = File.createTempFile("DawaTill-", ".pdf", receipts)
                renderReceipt(blocks, output)
                val ticket = UUID.randomUUID().toString()
                pending = ticket to output
                invoke.resolve(JSObject().apply { put("ticket", ticket) })
            } catch (_: Exception) {
                output?.delete()
                invoke.reject("Could not prepare receipt")
            }
        }
    }

    @Command
    fun shareReceipt(invoke: Invoke) {
        worker.execute {
            try {
                val ticket = invoke.parseArgs(ShareArgs::class.java).ticket
                val file = checkNotNull(pending?.takeIf { it.first == ticket }?.second)
                pending = null
                openChooser(invoke, file, "Receipt", "Share receipt")
            } catch (_: Exception) {
                invoke.reject("Could not share receipt")
            }
        }
    }

    private fun openChooser(invoke: Invoke, file: File, label: String, title: String) {
        val uri = FileProvider.getUriForFile(host, host.packageName + ".fileprovider", file)
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "application/pdf"
            putExtra(Intent.EXTRA_STREAM, uri)
            clipData = ClipData.newUri(host.contentResolver, label, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        host.runOnUiThread {
            try {
                check(inFront())
                host.startActivity(Intent.createChooser(intent, title))
                invoke.resolve(JSObject())
            } catch (_: Exception) {
                file.delete()
                invoke.reject("Could not open sharing")
            }
        }
    }

    private fun inFront() = host.hasWindowFocus() && !host.isFinishing && !host.isDestroyed

    /**
     * An A4 document as it was when the person asked for it. It is held in memory only, so what is
     * printed cannot change if the till locks behind the print screen, and printing leaves no file.
     */
    private class Sheet(val name: String, val pdf: ByteArray, val mayShare: Boolean) {
        val ticket: String = UUID.randomUUID().toString()
    }

    // Only the latest document waits here, and its ticket works once.
    private val sheet = AtomicReference<Sheet?>()

    private fun take(invoke: Invoke): Sheet {
        val ticket = invoke.parseArgs(ShareArgs::class.java).ticket
        return checkNotNull(sheet.getAndSet(null)?.takeIf { it.ticket == ticket })
    }

    private fun hold(invoke: Invoke, next: Sheet) {
        sheet.set(next)
        // Never asked for (the till locked meanwhile): it does not stay in memory.
        page.postDelayed({ sheet.compareAndSet(next, null) }, 60_000)
        invoke.resolve(JSObject().apply { put("ticket", next.ticket) })
    }

    // 8 mm, which every A4 printer can reach and the scan book is laid out for. The WebView counts the
    // margins in dots and then takes them for points (aw_pdf_exporter.cc), so at 300 dots an inch they
    // came out four times too wide. At 72 both are the same. A PDF is just as sharp.
    private val a4 = PrintAttributes.Builder()
        .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
        .setResolution(PrintAttributes.Resolution("pdf", "pdf", 72, 72))
        .setMinMargins(PrintAttributes.Margins(315, 315, 315, 315))
        .setColorMode(PrintAttributes.COLOR_MODE_COLOR)
        .build()

    /** The page puts one document in its print styles, then asks for this. */
    @Command
    fun preparePage(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(PageArgs::class.java)
            sheet.set(null)
            val (input, output) = ParcelFileDescriptor.createPipe()
            val written = CompletableFuture<Boolean>()
            val answered = AtomicBoolean()
            val stop = CancellationSignal()
            // A page the WebView never finishes must not leave the person without an answer.
            page.postDelayed({
                if (answered.compareAndSet(false, true)) {
                    stop.cancel()
                    invoke.reject("Could not prepare the document")
                }
            }, PREPARE_MS)
            printing.execute {
                try {
                    val pdf = ParcelFileDescriptor.AutoCloseInputStream(input).use { it.readBytes() }
                    // A WebView from 151 on closes the file itself, a moment before it says it is done.
                    check(written.get(DONE_S, TimeUnit.SECONDS))
                    check(pdf.size > 5 && String(pdf, 0, 5, Charsets.US_ASCII) == "%PDF-")
                    if (answered.compareAndSet(false, true))
                        hold(invoke, Sheet(args.name, pdf, !args.secret))
                } catch (_: Exception) {
                    if (answered.compareAndSet(false, true))
                        invoke.reject("Could not prepare the document")
                }
            }
            host.runOnUiThread {
                try {
                    PagePdf(page.createPrintDocumentAdapter(args.name), a4).write(output, stop) { ok ->
                        written.complete(ok)
                        output.close()
                    }
                } catch (_: Exception) {
                    written.complete(false)
                    output.close()
                }
            }
        } catch (_: Exception) {
            invoke.reject("Could not prepare the document")
        }
    }

    /** A PDF the page made itself (a report). Checked and bounded in src/phone.rs. */
    @Command
    fun prepareFile(invoke: Invoke) {
        worker.execute {
            try {
                val args = invoke.parseArgs(FileArgs::class.java)
                hold(invoke, Sheet(args.name, Base64.decode(args.data, Base64.DEFAULT), true))
            } catch (_: Exception) {
                invoke.reject("Could not prepare the document")
            }
        }
    }

    @Command
    fun shareSheet(invoke: Invoke) {
        worker.execute {
            var output: File? = null
            try {
                val next = take(invoke)
                check(next.mayShare)
                purgeReceipts()
                check(receipts.isDirectory || receipts.mkdirs())
                output = File.createTempFile(next.name + "-", ".pdf", receipts)
                output.writeBytes(next.pdf)
                openChooser(invoke, output, next.name, "Share " + next.name)
            } catch (_: Exception) {
                output?.delete()
                invoke.reject("Could not share the document")
            }
        }
    }

    /** Android's own print screen: Wi-Fi printers, a printer maker's app, or Save as PDF. */
    @Command
    fun printSheet(invoke: Invoke) {
        host.runOnUiThread {
            try {
                val next = take(invoke)
                check(inFront())
                val manager = host.getSystemService(Context.PRINT_SERVICE) as PrintManager
                manager.print(next.name, SheetAdapter(next), PrintAttributes.Builder()
                    .setMediaSize(PrintAttributes.MediaSize.ISO_A4).build())
                invoke.resolve(JSObject())
            } catch (_: Exception) {
                invoke.reject("Could not open printing")
            }
        }
    }

    private inner class SheetAdapter(sheet: Sheet) : PrintDocumentAdapter() {
        private val name = sheet.name
        @Volatile private var pdf: ByteArray? = sheet.pdf

        override fun onLayout(old: PrintAttributes?, new: PrintAttributes, cancel: CancellationSignal,
            callback: LayoutResultCallback, extras: Bundle?) {
            if (cancel.isCanceled) callback.onLayoutCancelled()
            else callback.onLayoutFinished(PrintDocumentInfo.Builder("$name.pdf")
                .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT).build(), false)
        }

        override fun onWrite(pages: Array<out PageRange>, output: ParcelFileDescriptor,
            cancel: CancellationSignal, callback: WriteResultCallback) {
            printing.execute {
                try {
                    val bytes = checkNotNull(pdf)
                    ParcelFileDescriptor.AutoCloseOutputStream(output).use { it.write(bytes) }
                    callback.onWriteFinished(arrayOf(PageRange.ALL_PAGES))
                } catch (_: Exception) {
                    if (cancel.isCanceled) callback.onWriteCancelled()
                    else callback.onWriteFailed("Could not print this document")
                }
            }
        }

        override fun onFinish() {
            pdf = null
        }
    }

    /** Print setup only: the one place that asks for Android's Bluetooth permission. */
    @Command
    fun bluetoothPrinters(invoke: Invoke) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            getPermissionState("bluetooth") != PermissionState.GRANTED)
            requestPermissionForAlias("bluetooth", invoke, "bluetoothAnswered")
        else bluetoothAnswered(invoke)
    }

    @PermissionCallback
    fun bluetoothAnswered(invoke: Invoke) {
        printing.execute {
            try {
                invoke.resolve(bluetooth.paired())
            } catch (_: Exception) {
                invoke.reject("Could not list the paired printers")
            }
        }
    }

    @Command
    fun printBluetooth(invoke: Invoke) {
        printing.execute {
            try {
                val args = invoke.parseArgs(PrintArgs::class.java)
                invoke.resolve(bluetooth.send(args.address, Base64.decode(args.data, Base64.DEFAULT)))
            } catch (_: Exception) {
                invoke.reject("Could not print")
            }
        }
    }

    @Command
    fun usbPrinters(invoke: Invoke) {
        printing.execute {
            try {
                invoke.resolve(usb.plugged())
            } catch (_: Exception) {
                invoke.reject("Could not list the USB printers")
            }
        }
    }

    @Command
    fun printUsb(invoke: Invoke) {
        printing.execute {
            try {
                val args = invoke.parseArgs(PrintArgs::class.java)
                invoke.resolve(
                    usb.send(args.address, args.name, Base64.decode(args.data, Base64.DEFAULT)))
            } catch (_: Exception) {
                invoke.reject("Could not print")
            }
        }
    }

    @Command
    fun credential(invoke: Invoke) {
        worker.execute {
            try {
                invoke.resolve(access(invoke.parseArgs(StoreArgs::class.java)))
            } catch (_: Exception) {
                invoke.reject("Android secure storage is unavailable. Unlock the phone and try again.")
            }
        }
    }

    private fun reason(word: String) = JSObject().apply { put("reason", word) }

    /** Why Voice Sale cannot run on this phone now, or nothing. Asks for no permission. */
    @Command
    fun voiceProblem(invoke: Invoke) {
        printing.execute { invoke.resolve(voice.problem()?.let(::reason) ?: JSObject()) }
    }

    /** The talk button: the one place that asks for the microphone. */
    @Command
    fun voiceMicrophone(invoke: Invoke) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) invoke.resolve(JSObject())
        else requestPermissionForAlias("microphone", invoke, "microphoneAnswered")
    }

    @PermissionCallback
    fun microphoneAnswered(invoke: Invoke) {
        invoke.resolve(if (getPermissionState("microphone") == PermissionState.GRANTED) JSObject()
            else reason("microphone"))
    }

    /** One call of the page to the engine, with its answer (apps/voice/android/jni.cpp). */
    @Command
    fun voice(invoke: Invoke) {
        printing.execute {
            try {
                val args = invoke.parseArgs(VoiceArgs::class.java)
                val answer = voice.ask(args.path, args.hint, Base64.decode(args.data, Base64.DEFAULT))
                invoke.resolve(JSObject().apply {
                    put("status", (answer[0].toInt() and 255 shl 8) or (answer[1].toInt() and 255))
                    put("search", (answer[2].toInt() and 1) != 0)
                    put("stop", (answer[2].toInt() and 2) != 0)
                    put("body", String(answer, 3, answer.size - 3, Charsets.UTF_8))
                })
            } catch (error: Throwable) {
                // Whatever the engine did, the till goes on.
                invoke.resolve(reason(if (error is VoiceLine.TooSlow) "slow" else voice.problem() ?: "stopped"))
            }
        }
    }

    override fun onStop() = voice.rest()

    override fun onResume() = voice.wake()
}
