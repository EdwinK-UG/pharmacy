package ug.dawa.pharmacy.pos

import android.app.Activity
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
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
class StoreArgs {
    lateinit var name: String
    lateinit var action: String
    var value: String? = null
}

// Only the Rust shell has access to this plugin. The page has no plugin permissions for it.
@TauriPlugin
class PhonePlugin(private val host: Activity) : Plugin(host) {
    private val worker = Executors.newSingleThreadExecutor()
    private val alias = "dawa.phone.v1"

    override fun load(webView: WebView) {
        host.runOnUiThread {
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
