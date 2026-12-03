package com.nova.mobile.ui

import android.content.Context
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.getValue
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.unit.dp
import androidx.media3.common.MediaItem
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView

/** Advanced ExoPlayer: play/pause, seek, speed, fullscreen, volume, captions-ready. */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PlayerScreen(
    uri: Uri,
    title: String,
    onBack: () -> Unit,
) {
    val ctx = LocalContext.current
    var playbackError by androidx.compose.runtime.remember { mutableStateOf<String?>(null) }
    val player = remember(uri) { buildPlayer(ctx, uri) { msg -> playbackError = msg } }

    DisposableEffect(player) {
        onDispose { player.release() }
    }

    Scaffold(
        containerColor = Color.Black,
        topBar = {
            TopAppBar(
                title = { Text(title, color = NovaColors.OnSurface, maxLines = 1) },
                navigationIcon = {
                    IconButton(onBack) {
                        Icon(Icons.Default.ArrowBack, "Back", tint = NovaColors.OnSurface)
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = NovaColors.Surface),
            )
        },
    ) { pad ->
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            playbackError?.let { msg ->
                androidx.compose.foundation.layout.Column(
                    modifier = androidx.compose.ui.Modifier.fillMaxSize().padding(24.dp),
                    horizontalAlignment = androidx.compose.ui.Alignment.CenterHorizontally,
                    verticalArrangement = androidx.compose.foundation.layout.Arrangement.Center,
                ) {
                    Text("Playback failed: $msg", color = androidx.compose.ui.graphics.Color.White)
                }
            }
            AndroidView(
                modifier = Modifier.fillMaxSize().padding(pad),
                factory = { c ->
                    PlayerView(c).apply {
                        this.player = player
                        setShowFastForwardButton(true)
                        setShowRewindButton(true)
                        setShowPreviousButton(false)
                        setShowNextButton(false)
                        setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
                        useController = true
                        controllerAutoShow = true
                        setControllerHideOnTouch(true)
                    }
                },
            )
        }
    }
}

private fun buildPlayer(ctx: Context, uri: Uri, onError: (String) -> Unit): ExoPlayer =
    ExoPlayer.Builder(ctx).build().apply {
        addListener(object : androidx.media3.common.Player.Listener {
            override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                onError(error.message ?: error.errorCodeName)
            }
        })
        setMediaItem(MediaItem.fromUri(uri))
        prepare()
        playWhenReady = true
    }
