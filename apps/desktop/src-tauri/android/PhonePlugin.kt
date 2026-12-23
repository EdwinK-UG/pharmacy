package ug.dawa.pharmacy.pos

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.pdf.PdfDocument
import androidx.core.content.FileProvider
import java.util.UUID
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.security.KeyStore
import java.util.concurrent.Executors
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

// Only the Rust shell has access to this plugin. The page has no plugin permissions for it.
@TauriPlugin
class PhonePlugin(private val host: Activity) : Plugin(host) {
    private val worker = Executors.newSingleThreadExecutor()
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
                val uri = FileProvider.getUriForFile(host, host.packageName + ".fileprovider", file)
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = "application/pdf"
                    putExtra(Intent.EXTRA_STREAM, uri)
                    clipData = ClipData.newUri(host.contentResolver, "Receipt", uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                host.runOnUiThread {
                    try {
                        check(host.hasWindowFocus() && !host.isFinishing && !host.isDestroyed)
                        host.startActivity(Intent.createChooser(intent, "Share receipt"))
                        invoke.resolve(JSObject())
                    } catch (_: Exception) {
                        file.delete()
                        invoke.reject("Could not open sharing")
                    }
                }
            } catch (_: Exception) {
                invoke.reject("Could not share receipt")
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
}
