package com.nova.mobile.ui

import android.content.Context
import android.content.Intent
import com.nova.mobile.DownloadQueue
import com.nova.mobile.DownloadWorker
import com.nova.mobile.Prefs
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.CloudDownload
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Badge
import androidx.compose.material3.BottomAppBar
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.work.WorkInfo
import androidx.work.WorkManager
import kotlinx.coroutines.flow.map
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.nova.mobile.Delivery
import com.nova.mobile.Platform

enum class HomeTab { PLATFORMS, DOWNLOADS, SETTINGS }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(
    username: String,
    ctx: Context,
    platforms: List<Platform>,
    deliveries: List<Delivery>,
    loading: Boolean,
    autoDownload: Boolean,
    tab: HomeTab,
    onTab: (HomeTab) -> Unit,
    onPlatform: (Platform) -> Unit,
    onManage: () -> Unit,
    onRefresh: () -> Unit,
    onManualDownload: (Delivery) -> Unit,
    onCancel: (Int) -> Unit,
    onPlay: (Delivery) -> Unit,
    onDelete: (Delivery) -> Unit,
    onDeleteMany: (List<Delivery>) -> Unit,
    onAutoChange: (Boolean) -> Unit,
    onLogout: () -> Unit,
) {
    Scaffold(
        containerColor = NovaColors.Background,
        topBar = {
            TopAppBar(
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            Modifier.size(34.dp).clip(CircleShape).background(NovaColors.PrimaryDark),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(username.take(1).uppercase(), color = Color.White, fontWeight = FontWeight.Bold)
                        }
                        Spacer(Modifier.size(12.dp))
                        Column {
                            Text("NOVA Studio", color = NovaColors.OnSurface, fontSize = 17.sp, fontWeight = FontWeight.Bold)
                            Text(username, color = NovaColors.Muted, fontSize = 11.sp)
                        }
                    }
                },
                actions = {
                    IconButton(onClick = onRefresh) {
                        Icon(Icons.Default.Refresh, "Refresh", tint = NovaColors.Muted)
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = NovaColors.Surface,
                    titleContentColor = NovaColors.OnSurface,
                ),
            )
        },
        bottomBar = {
            BottomAppBar(containerColor = NovaColors.Surface, tonalElevation = 0.dp) {
                val items = listOf(
                    Triple(HomeTab.PLATFORMS, Icons.Default.Folder, "Platforms"),
                    Triple(HomeTab.DOWNLOADS, Icons.Default.CloudDownload, "Downloads"),
                    Triple(HomeTab.SETTINGS, Icons.Default.Settings, "Settings"),
                )
                items.forEach { (t, icon, label) ->
                    NavigationBarItem(
                        selected = tab == t,
                        onClick = { onTab(t) },
                        icon = { Icon(icon, null) },
                        label = { Text(label, fontSize = 10.sp) },
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = NovaColors.Primary,
                            selectedTextColor = NovaColors.Primary,
                            unselectedIconColor = NovaColors.Muted,
                            unselectedTextColor = NovaColors.Muted,
                            indicatorColor = NovaColors.SurfaceAlt,
                        ),
                    )
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            when (tab) {
                HomeTab.PLATFORMS -> PlatformsTab(platforms, loading, onPlatform, onManage)
                HomeTab.DOWNLOADS -> DownloadsTab(deliveries, onManualDownload, onCancel, onPlay, onDelete, onDeleteMany, ctx)
                HomeTab.SETTINGS -> SettingsTab(autoDownload, onAutoChange, onLogout, username)
            }
        }
    }
}

@Composable
private fun PlatformsTab(
    platforms: List<Platform>,
    loading: Boolean,
    onPlatform: (Platform) -> Unit,
    onManage: () -> Unit,
) {
    if (loading) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(color = NovaColors.Primary)
        }
        return
    }
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        item {
            Spacer(Modifier.height(20.dp))
            Text("Your platforms", color = NovaColors.OnSurface, fontSize = 24.sp, fontWeight = FontWeight.Bold)
            Text(
                "Tap a platform to see its links and history",
                color = NovaColors.Muted,
                fontSize = 12.sp,
            )
            Spacer(Modifier.height(10.dp))
            Button(
                onClick = onManage,
                colors = ButtonDefaults.buttonColors(containerColor = NovaColors.SurfaceAlt, contentColor = NovaColors.Primary),
                shape = RoundedCornerShape(10.dp),
            ) {
                Icon(Icons.Default.Edit, null, Modifier.size(16.dp))
                Spacer(Modifier.size(6.dp))
                Text("Add / Edit / Delete links", fontSize = 12.sp)
            }
            Spacer(Modifier.height(12.dp))
        }
        if (platforms.isEmpty()) {
            item {
                Card(
                    colors = CardDefaults.cardColors(containerColor = NovaColors.Surface),
                    shape = RoundedCornerShape(16.dp),
                ) {
                    Text(
                        "No platforms yet. Add a job on the NOVA website first.",
                        color = NovaColors.Muted,
                        modifier = Modifier.padding(20.dp),
                    )
                }
            }
        }
        items(platforms) { p ->
            Card(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 5.dp)
                    .clickable { onPlatform(p) },
                colors = CardDefaults.cardColors(containerColor = NovaColors.Surface),
                shape = RoundedCornerShape(16.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth().padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        Modifier.size(44.dp).clip(CircleShape).background(NovaColors.SurfaceAlt),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            p.name.take(1).uppercase(),
                            color = NovaColors.Primary,
                            fontWeight = FontWeight.Bold,
                            fontSize = 18.sp,
                        )
                    }
                    Spacer(Modifier.size(14.dp))
                    Column(Modifier.weight(1f)) {
                        Text(p.name.replaceFirstChar { it.uppercase() }, color = NovaColors.OnSurface, fontWeight = FontWeight.SemiBold)
                        Text("${p.tasks.size} jobs", color = NovaColors.Muted, fontSize = 11.sp)
                    }
                    Badge(containerColor = NovaColors.PrimaryDark) {
                        Text("${p.totalLinks}", color = Color.White, fontSize = 11.sp)
                    }
                }
            }
        }
        item { Spacer(Modifier.height(16.dp)) }
    }
}

@Composable
private fun DownloadsTab(
    deliveries: List<Delivery>,
    onManualDownload: (Delivery) -> Unit,
    onCancel: (Int) -> Unit,
    onPlay: (Delivery) -> Unit,
    onDelete: (Delivery) -> Unit,
    onDeleteMany: (List<Delivery>) -> Unit,
    ctx: Context,
) {
    var refresh by remember { mutableStateOf(0) }
    var selecting by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf<Set<Int>>(emptySet()) }
    val visible = deliveries.filter { !Prefs.isHidden(ctx, it.id) }
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Spacer(Modifier.height(20.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Downloads", color = NovaColors.OnSurface, fontSize = 24.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
            TextButton(onClick = {
                selecting = !selecting
                selected = emptySet()
            }) { Text(if (selecting) "Done" else "Select", color = NovaColors.Primary, fontSize = 13.sp) }
        }
        Text("${visible.size} video${if (visible.size == 1) "" else "s"}", color = NovaColors.Muted, fontSize = 12.sp)
        Spacer(Modifier.height(14.dp))
        if (selecting) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = { selected = if (selected.size == visible.size) emptySet() else visible.map { it.id }.toSet() },
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = NovaColors.Primary),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.weight(1f),
                ) { Text(if (selected.size == visible.size) "Deselect all" else "Select all", fontSize = 12.sp) }
                Button(
                    onClick = {
                        onDeleteMany(visible.filter { selected.contains(it.id) })
                        selected = emptySet()
                        selecting = false
                        refresh++
                    },
                    enabled = selected.isNotEmpty(),
                    colors = ButtonDefaults.buttonColors(containerColor = NovaColors.Danger, contentColor = Color.White),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.weight(1f),
                ) { Text("Delete (${selected.size})", fontSize = 12.sp) }
            }
            Spacer(Modifier.height(12.dp))
        }
        if (visible.isEmpty()) {
            Card(colors = CardDefaults.cardColors(containerColor = NovaColors.Surface), shape = RoundedCornerShape(16.dp)) {
                Column(Modifier.padding(28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Icon(Icons.Default.CheckCircle, null, tint = NovaColors.Online, modifier = Modifier.size(40.dp))
                    Spacer(Modifier.size(10.dp))
                    Text("All caught up", color = NovaColors.OnSurface, fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                    Text("No videos waiting for download", color = NovaColors.Muted, fontSize = 12.sp)
                }
            }
        } else {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(visible) { d ->
                    DownloadRow(d, ctx, refresh, onManualDownload, onCancel, onPlay, onDelete,
                        selecting, selected.contains(d.id)) { checked ->
                        selected = if (checked) selected + d.id else selected - d.id
                    }
                }
            }
        }
    }
}

private data class DLState(val s: WorkInfo.State?, val p: Int, val sp: String, val err: String)

/** Colour-coded status chip used across download rows. */
@Composable
private fun StatusChip(text: String, color: androidx.compose.ui.graphics.Color) {
    Card(
        colors = CardDefaults.cardColors(containerColor = color.copy(alpha = 0.15f)),
        shape = RoundedCornerShape(6.dp),
    ) {
        Text(text, color = color, fontSize = 10.sp, fontWeight = FontWeight.Bold,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp))
    }
}

private fun dlState(s: WorkInfo.State?, p: Int, sp: String, err: String) = DLState(s, p, sp, err)

@Composable
private fun DownloadRow(
    d: Delivery,
    ctx: Context,
    refresh: Int,
    onManualDownload: (Delivery) -> Unit,
    onCancel: (Int) -> Unit,
    onPlay: (Delivery) -> Unit,
    onDelete: (Delivery) -> Unit,
    selecting: Boolean = false,
    isSelected: Boolean = false,
    onCheck: (Boolean) -> Unit = {},
) {
    var state by remember(d.id, refresh) { mutableStateOf<WorkInfo.State?>(null) }
    var pct by remember(d.id, refresh) { mutableStateOf(0) }
    var speed by remember(d.id, refresh) { mutableStateOf("") }
    var error by remember(d.id, refresh) { mutableStateOf("") }
    val saved = Prefs.isDownloaded(ctx, d.id, d.fileName)
    var canceled by remember(d.id, refresh) { mutableStateOf(Prefs.isCanceled(ctx, d.id)) }

    LaunchedEffect(d.id, refresh) {
        WorkManager.getInstance(ctx).getWorkInfosForUniqueWorkFlow(DownloadQueue.name(d.id))
            .map { infos ->
                val w = infos.firstOrNull()
                dlState(
                    w?.state,
                    when (w?.state) {
                        WorkInfo.State.RUNNING -> w.progress.getInt(DownloadWorker.PROGRESS, 0)
                        WorkInfo.State.SUCCEEDED -> 100
                        else -> 0
                    },
                    w?.progress?.getString(DownloadWorker.SPEED) ?: "",
                    w?.outputData?.getString("error") ?: "",
                )
            }
            .collect { t -> state = t.s; pct = t.p; speed = t.sp; error = t.err }
    }

    val running = state == WorkInfo.State.RUNNING || state == WorkInfo.State.ENQUEUED || state == WorkInfo.State.BLOCKED
    val failed = state == WorkInfo.State.FAILED || error.isNotBlank()

    Card(
        Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = NovaColors.Surface),
        shape = RoundedCornerShape(16.dp),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (selecting) {
                    androidx.compose.material3.Checkbox(
                        checked = isSelected,
                        onCheckedChange = onCheck,
                        colors = androidx.compose.material3.CheckboxDefaults.colors(
                            checkedColor = NovaColors.Primary,
                            uncheckedColor = NovaColors.Muted,
                        ),
                    )
                    Spacer(Modifier.size(8.dp))
                }
                Box(
                    Modifier.size(42.dp).clip(RoundedCornerShape(12.dp)).background(NovaColors.SurfaceAlt),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (saved) Icons.Default.CheckCircle else Icons.Default.CloudDownload,
                        null,
                        tint = if (saved) NovaColors.Online else NovaColors.Primary,
                        modifier = Modifier.size(22.dp),
                    )
                }
                Spacer(Modifier.size(12.dp))
                Column(Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            d.title.ifBlank { d.fileName },
                            color = NovaColors.OnSurface,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Spacer(Modifier.size(4.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                        when {
                            saved -> StatusChip("DOWNLOADED", NovaColors.Online)
                            state == WorkInfo.State.CANCELLED || canceled -> StatusChip("CANCELED", NovaColors.Muted)
                            failed -> StatusChip("FAILED", NovaColors.Danger)
                            state == WorkInfo.State.ENQUEUED || state == WorkInfo.State.BLOCKED -> StatusChip("PENDING", NovaColors.Warning)
                            running -> StatusChip("DOWNLOADING", NovaColors.Primary)
                            else -> StatusChip(if (d.platform == "edited") "EDITING" else "READY", NovaColors.SurfaceAlt)
                        }
                    }
                    Spacer(Modifier.size(4.dp))
                    Text(
                        if (saved) "Movies/NOVA" else "${d.platform} · ${d.size / 1_000_000} MB",
                        color = NovaColors.Muted,
                        fontSize = 10.sp,
                    )
                }
                when {
                    saved || state == WorkInfo.State.SUCCEEDED -> {
                        TextButton(onClick = { onPlay(d) }) {
                            Text("▶ Play", color = NovaColors.Primary, fontSize = 12.sp)
                        }
                        IconButton(onClick = {
                            try { ctx.startActivity(Intent(Intent.ACTION_GET_CONTENT).apply { type = "video/*" }) } catch (_: Exception) {}
                        }) { Icon(Icons.Default.Folder, "Open file", tint = NovaColors.Primary) }
                        IconButton(onClick = { onDelete(d) }) {
                            Icon(Icons.Default.Delete, "Delete file", tint = NovaColors.Danger)
                        }
                    }
                    running -> {
                        TextButton(onClick = {
                            Prefs.markCanceled(ctx, d.id)
                            canceled = true
                            state = WorkInfo.State.CANCELLED
                            onCancel(d.id)
                        }) {
                            Text("Cancel", color = NovaColors.Danger, fontSize = 12.sp)
                        }
                    }
                    failed -> {
                        TextButton(onClick = {
                            Prefs.clearCanceled(ctx, d.id)
                            canceled = false
                            onManualDownload(d)
                        }) {
                            Text("Retry", color = NovaColors.Warning, fontSize = 12.sp)
                        }
                    }
                    canceled -> {
                        TextButton(onClick = {
                            Prefs.clearCanceled(ctx, d.id)
                            canceled = false
                            onManualDownload(d)
                        }) { Text("Resume", color = NovaColors.Primary, fontSize = 12.sp) }
                    }
                    else -> {
                        Button(
                            onClick = { onManualDownload(d) },
                            colors = ButtonDefaults.buttonColors(containerColor = NovaColors.Primary),
                            shape = RoundedCornerShape(10.dp),
                        ) { Text("Download", fontSize = 12.sp) }
                    }
                }
            }
            if (running) {
                Spacer(Modifier.size(10.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Downloading $pct%", color = NovaColors.OnSurface, fontSize = 12.sp, modifier = Modifier.weight(1f))
                    Text(speed, color = NovaColors.Primary, fontSize = 11.sp)
                }
                Spacer(Modifier.size(5.dp))
                LinearProgressIndicator(
                    progress = { pct / 100f },
                    modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
                    color = NovaColors.Primary,
                    trackColor = NovaColors.SurfaceAlt,
                )
            }
            if (failed && error.isNotBlank()) {
                Spacer(Modifier.size(6.dp))
                Text(error, color = NovaColors.Danger, fontSize = 11.sp, maxLines = 2)
            }
        }
    }
}



@Composable
private fun SettingsTab(
    auto: Boolean,
    onAuto: (Boolean) -> Unit,
    onLogout: () -> Unit,
    username: String,
) {
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Spacer(Modifier.height(20.dp))
        Text("Settings", color = NovaColors.OnSurface, fontSize = 24.sp, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(16.dp))
        Card(colors = CardDefaults.cardColors(containerColor = NovaColors.Surface), shape = RoundedCornerShape(16.dp)) {
            Row(Modifier.fillMaxWidth().padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Auto-download", color = NovaColors.OnSurface, fontWeight = FontWeight.SemiBold)
                    Text("Save videos to gallery automatically", color = NovaColors.Muted, fontSize = 11.sp)
                }
                Switch(
                    checked = auto,
                    onCheckedChange = onAuto,
                    colors = SwitchDefaults.colors(
                        checkedThumbColor = Color.White,
                        checkedTrackColor = NovaColors.Primary,
                        uncheckedThumbColor = NovaColors.Muted,
                        uncheckedTrackColor = NovaColors.SurfaceAlt,
                    ),
                )
            }
        }
        Spacer(Modifier.height(12.dp))
        Card(colors = CardDefaults.cardColors(containerColor = NovaColors.Surface), shape = RoundedCornerShape(16.dp)) {
            Row(Modifier.fillMaxWidth().padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Person, null, tint = NovaColors.Muted)
                Spacer(Modifier.size(12.dp))
                Column {
                    Text(username, color = NovaColors.OnSurface)
                    Text("Signed in", color = NovaColors.Online, fontSize = 11.sp)
                }
            }
        }
        Spacer(Modifier.height(24.dp))
        Button(
            onClick = onLogout,
            colors = ButtonDefaults.buttonColors(containerColor = NovaColors.SurfaceAlt, contentColor = NovaColors.Danger),
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Icon(Icons.Default.Delete, null, Modifier.size(18.dp)); Spacer(Modifier.size(8.dp)); Text("Sign out")
        }
    }
}
