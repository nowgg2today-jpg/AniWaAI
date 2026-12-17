package com.rexizz.aniwa

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.util.zip.ZipInputStream

class NodeService : Service() {

    companion object {
        init {
            System.loadLibrary("native-lib")
            System.loadLibrary("node")
        }

        @Volatile
        var started = false

        @Volatile
        var statusText = "Initializing AniWa AI..."

        private const val CHANNEL_ID = "aniwa_bot_channel"
        private const val NOTIF_ID = 1001
        private const val ASSET_VERSION = "v2.1.10"
    }

    private var wakeLock: PowerManager.WakeLock? = null

    external fun startNodeWithArguments(arguments: Array<String>): Int

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        val notification = buildNotification("AniWa AI WhatsApp Bot is running")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID, notification)
        }

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AniWaAI::BotWakeLock").apply {
            acquire(24 * 60 * 60 * 1000L)
        }

        if (!started) {
            started = true
            Thread {
                try {
                    val nodeDir = File(filesDir, "nodejs-project")
                    val versionFile = File(nodeDir, ".asset_version")
                    if (!versionFile.exists() || versionFile.readText() != ASSET_VERSION) {
                        statusText = "Extracting bot engine (first launch)..."
                        if (!nodeDir.exists()) nodeDir.mkdirs()
                        unzipAssets("nodejs-project.zip", nodeDir)
                        versionFile.writeText(ASSET_VERSION)
                    }
                    statusText = "Starting WhatsApp & AI server..."
                    val entry = File(nodeDir, "server.js").absolutePath
                    val code = startNodeWithArguments(arrayOf("node", entry))
                    val errFile = File(nodeDir, "boot_error.txt")
                    statusText = if (errFile.exists()) {
                        "Error (code $code): ${errFile.readText()}"
                    } else {
                        "Engine stopped (code $code)"
                    }
                } catch (e: Exception) {
                    statusText = "Startup error: ${e.message}"
                }
            }.start()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onDestroy() {
        wakeLock?.let { if (it.isHeld) it.release() }
        super.onDestroy()
    }

    private fun unzipAssets(zipAssetName: String, targetDir: File) {
        val buffer = ByteArray(16384)
        ZipInputStream(BufferedInputStream(assets.open(zipAssetName))).use { zis ->
            var entry = zis.nextEntry
            while (entry != null) {
                val outFile = File(targetDir, entry.name)
                if (entry.isDirectory) {
                    outFile.mkdirs()
                } else {
                    outFile.parentFile?.mkdirs()
                    FileOutputStream(outFile).use { fos ->
                        var count: Int
                        while (zis.read(buffer).also { count = it } != -1) {
                            fos.write(buffer, 0, count)
                        }
                    }
                }
                zis.closeEntry()
                entry = zis.nextEntry
            }
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "AniWa AI Background Service",
                NotificationManager.IMPORTANCE_LOW
            )
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java)
        val pending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("AniWa AI")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentIntent(pending)
            .setOngoing(true)
            .build()
    }
}
