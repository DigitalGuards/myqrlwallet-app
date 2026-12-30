package expo.modules.chosenfile

import android.app.Activity
import android.content.ContentResolver
import android.content.ContentValues
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.provider.OpenableColumns
import androidx.annotation.RequiresApi
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import java.security.MessageDigest

// The request code with which react-native-webview opens a file chooser
// (RNCWebViewModuleImpl.PICKER).
private const val WEB_VIEW_PICKER = 1

/**
 * Copies the file that was chosen last in the web view into the phone's
 * Downloads.
 *
 * Android takes the location out of a photo or video before an app reads it, so
 * the bytes that the wallet page seals may exist nowhere on the phone. The app
 * reads the chosen document again, which gives the same bytes, and compares the
 * SHA-512 with the page's before the copy becomes visible.
 */
class ChosenFileModule : Module() {
  @Volatile
  private var chosen: Uri? = null

  override fun definition() = ModuleDefinition {
    Name("ChosenFile")

    // MediaStore.Downloads takes files without a permission since Android 10,
    // the first version that takes locations out.
    Constant("canSave") {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
    }

    OnActivityResult { _, (requestCode, resultCode, data) ->
      if (requestCode == WEB_VIEW_PICKER && resultCode == Activity.RESULT_OK) {
        chosen = data?.data?.takeIf { it.scheme == ContentResolver.SCHEME_CONTENT }
      }
    }

    AsyncFunction("save") Coroutine { fingerprint: String ->
      val source = chosen
      if (source == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        return@Coroutine false
      }
      val resolver = appContext.reactContext?.contentResolver
        ?: throw Exceptions.ReactContextLost()
      return@Coroutine withContext(Dispatchers.IO) {
        copyToDownloads(resolver, source, fingerprint)
      }
    }
  }

  @RequiresApi(Build.VERSION_CODES.Q)
  private fun copyToDownloads(
    resolver: ContentResolver,
    source: Uri,
    fingerprint: String
  ): Boolean {
    val pending = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, nameOf(resolver, source))
      put(
        MediaStore.MediaColumns.MIME_TYPE,
        resolver.getType(source) ?: "application/octet-stream"
      )
      // Hidden from every other app until the bytes are proven to be the right ones.
      put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    val downloads = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
    val copy = resolver.insert(downloads, pending) ?: throw IOException("No entry in Downloads")
    var kept = false
    try {
      if (copyWithSha512(resolver, source, copy) == fingerprint) {
        val visible = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
        kept = resolver.update(copy, visible, null, null) == 1
      }
      return kept
    } finally {
      if (!kept) resolver.delete(copy, null, null)
    }
  }

  private fun copyWithSha512(resolver: ContentResolver, source: Uri, copy: Uri): String {
    val digest = MessageDigest.getInstance("SHA-512")
    val input = resolver.openInputStream(source) ?: throw IOException("The file is gone")
    input.use {
      val output = resolver.openOutputStream(copy) ?: throw IOException("Downloads takes no file")
      output.use {
        val buffer = ByteArray(256 * 1024)
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          digest.update(buffer, 0, count)
          output.write(buffer, 0, count)
        }
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  private fun nameOf(resolver: ContentResolver, source: Uri): String {
    val columns = arrayOf(OpenableColumns.DISPLAY_NAME)
    val name = resolver.query(source, columns, null, null, null)?.use { row ->
      if (row.moveToFirst()) row.getString(0) else null
    }
    return name?.takeIf { it.isNotBlank() } ?: "MyQRLProof"
  }
}
