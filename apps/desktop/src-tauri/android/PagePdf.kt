// Android lets only its own package make these two callbacks, so this file is in that package.
package android.print

import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor

/** Writes what a print adapter would print as a PDF, without opening the print screen. */
class PagePdf(
    private val adapter: PrintDocumentAdapter,
    private val attributes: PrintAttributes,
) {
    /** Call on the main thread. [done] runs once, after the last byte is in [output]. */
    fun write(output: ParcelFileDescriptor, done: (Boolean) -> Unit) {
        fun end(ok: Boolean) {
            adapter.onFinish()
            done(ok)
        }
        adapter.onStart()
        adapter.onLayout(null, attributes, CancellationSignal(),
            object : PrintDocumentAdapter.LayoutResultCallback() {
                override fun onLayoutFinished(info: PrintDocumentInfo, changed: Boolean) {
                    adapter.onWrite(arrayOf(PageRange.ALL_PAGES), output, CancellationSignal(),
                        object : PrintDocumentAdapter.WriteResultCallback() {
                            override fun onWriteFinished(pages: Array<out PageRange>) = end(true)
                            override fun onWriteFailed(error: CharSequence?) = end(false)
                            override fun onWriteCancelled() = end(false)
                        })
                }
                override fun onLayoutFailed(error: CharSequence?) = end(false)
                override fun onLayoutCancelled() = end(false)
            }, Bundle())
    }
}
