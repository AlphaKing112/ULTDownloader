document.addEventListener('DOMContentLoaded', () => {
    // --- Elements ---
    const navTabs = document.querySelectorAll('.nav-tab');
    const toolViews = document.querySelectorAll('.tool-view');
    const tabTitle = document.getElementById('tab-title');
    const optionBadge = document.getElementById('option-number-badge');
    const headerIcon = document.getElementById('tool-header-icon');
    const actionBtn = document.getElementById('action-btn');
    const copyCmdBtn = document.getElementById('copy-cmd-btn');
    const consoleOutput = document.getElementById('console-output');
    const clearConsoleBtn = document.getElementById('clear-console-btn');
    const copyLogBtn = document.getElementById('copy-log-btn');
    const generatedCliCode = document.getElementById('generated-cli-code');
    
    // Status & Backend indicators
    const backendStatusIndicator = document.getElementById('backend-status-indicator');
    const backendStatusText = document.getElementById('backend-status-text');

    // Tags & Meta card
    const extractedMetaCard = document.getElementById('extracted-results-card');
    const tagsCloudContainer = document.getElementById('results-video-tags-cloud');
    const descriptionBoxContainer = document.getElementById('results-text-box');

    // Modal elements
    const cmdModalOverlay = document.getElementById('cmd-modal-overlay');
    const modalCliCode = document.getElementById('modal-cli-code');

    function applyYouTubeCoverFallback(imgEl, ytId, onNextSrc = null) {
        if (!imgEl || !ytId) return;
        imgEl.onerror = function() {
            let nextSrc = '';
            if (this.src.includes('maxresdefault.jpg')) nextSrc = `https://img.youtube.com/vi/${ytId}/hq720.jpg`;
            else if (this.src.includes('hq720.jpg')) nextSrc = `https://img.youtube.com/vi/${ytId}/sddefault.jpg`;
            else if (this.src.includes('sddefault.jpg')) nextSrc = `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
            if (nextSrc) {
                this.src = nextSrc;
                if (typeof onNextSrc === 'function') onNextSrc(nextSrc);
            }
        };
    }

    function triggerFileDownload(href, filename, { revokeMs = 0, showReadyBar = true, newTab = false } = {}) {
        if (!href) return;
        if (showReadyBar && typeof showDownloadReadyBar === 'function') {
            showDownloadReadyBar(href, filename);
        }
        const a = document.createElement('a');
        a.href = href;
        if (filename) a.download = filename;
        if (newTab) a.target = '_blank';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        if (revokeMs > 0 && href.startsWith('blob:')) {
            setTimeout(() => URL.revokeObjectURL(href), revokeMs);
        }
    }

    // Current state
    let activeTabId = 'tab-section-clipper';
    let isServerConnected = false;
    let isTaskRunning = false;
    let serverGpuInfo = { available: false, codec: 'libx264', label: 'CPU (libx264)', shortLabel: 'CPU x264' };
    let gpuEncodingPreferred = localStorage.getItem('ult_use_gpu') !== 'false';
    let unreadConsoleErrors = 0;

    // --- Tab Definitions & Metadata ---
    const tabMetadata = {
        'tab-quick-download': {
            title: 'Quick Video Downloader',
            optionBadge: '4K Direct',
            icon: 'fa-cloud-arrow-down',
            btnText: 'Download Video (MAX Quality)',
            tip: 'Downloads highest quality video + audio with yt-dlp and merges into MP4.'
        },
        'tab-section-clipper': {
            title: 'VOD Clip Studio',
            optionBadge: 'Single Clip',
            icon: 'fa-scissors',
            btnText: 'Cut & Download Clip',
            tip: 'Auto-detects Kick VODs, Twitch VODs, or YouTube videos with visual IN/OUT markers.'
        },
        'tab-multi-section': {
            title: 'VOD Clip Studio',
            optionBadge: 'Batch Queue',
            icon: 'fa-layer-group',
            btnText: 'Batch Download All Clips',
            tip: 'Pin multiple timestamp ranges on the timeline to batch-export consecutive clips.'
        },
        'tab-shorts-harvest': {
            title: 'YouTube Shorts Harvester',
            optionBadge: 'Bulk Shorts',
            icon: 'fa-brands fa-youtube',
            btnText: 'Download Channel Shorts (<60s)',
            tip: 'Scrapes an entire channel for Shorts under 61s and tracks downloaded archive.'
        },
        'tab-silence-cutter': {
            title: 'Audio Silence Cutter',
            optionBadge: 'Auto-Editor',
            icon: 'fa-wand-magic-sparkles',
            btnText: 'Remove Silent Pauses',
            tip: 'Downloads video and uses Auto-Editor to cut silent sections based on dB threshold.'
        },
        'tab-file-converter': {
            title: 'Media MP4 Converter',
            optionBadge: 'FFmpeg / GPU',
            icon: 'fa-file-video',
            btnText: 'Convert File to MP4',
            tip: 'Uses FFmpeg (with local GPU acceleration when available) to remux or encode media.'
        },
        'tab-yt-tags': {
            title: 'Tags & AI Transcript',
            optionBadge: 'Whisper AI',
            icon: 'fa-tags',
            btnText: 'Analyze Video Metadata',
            tip: 'Extracts video tags and description or generates speaker-colored Whisper AI transcripts.'
        },
        'tab-yt-thumbnail': {
            title: 'Frame & Thumbnail Grabber',
            optionBadge: 'HD Frame',
            icon: 'fa-regular fa-image',
            btnText: 'Capture / Fetch Thumbnail Frame',
            tip: 'Extracts high-resolution cover thumbnails or exact timestamp frames across YouTube, Twitch, and Kick.'
        },
        'tab-hdd-mirror': {
            title: 'HDD Export Backup',
            optionBadge: 'Windows Sync',
            icon: 'fa-solid fa-hard-drive',
            btnText: 'Run Robocopy HDD Sync',
            tip: 'Mirrors local export clips folder to external HDD drive with error retries.'
        },
        'tab-emote-fetcher': {
            title: 'VOD Emote Fetcher',
            optionBadge: 'MediaPipe AI',
            icon: 'fa-regular fa-face-laugh-squint',
            btnText: 'Scan VOD for Emote Faces',
            tip: 'Scans VOD frames for peak facial expressions using MediaPipe 52-Blendshapes and exports Twitch emotes.'
        },
        'tab-ai-image': {
            title: 'AI Image Studio',
            optionBadge: 'Unsloth Local',
            icon: 'fa-solid fa-palette',
            btnText: 'Generate Image with Unsloth',
            tip: 'Paste a reference image (Ctrl+V), describe what you want, and generate a new image locally via Unsloth Studio.'
        }
    };

    const mobileToolDropdown = document.getElementById('mobile-tool-dropdown');

    function updateActionBtnForTab() {
        const meta = tabMetadata[activeTabId];
        if (!meta) return;
        let btnLabel = meta.btnText;
        if (activeTabId === 'tab-quick-download') {
            const fmt = document.getElementById('quick-format')?.value || '';
            if (fmt === 'audio_mp3') btnLabel = 'Download Audio (MP3)';
            else if (fmt === 'audio_m4a') btnLabel = 'Download Audio (M4A)';
            else if (fmt === 'compat_mp4') btnLabel = 'Download Universal MP4';
            else if (fmt.includes('1440')) btnLabel = 'Download Video (1440p 2K)';
            else if (fmt === 'bestvideo[height<=1080]+bestaudio/best') btnLabel = 'Download Video (1080p HD)';
            else if (fmt === 'bestvideo[height<=720]+bestaudio/best') btnLabel = 'Download Video (720p HD)';
        } else if (activeTabId === 'tab-section-clipper') {
            const preset = document.getElementById('section-format-preset')?.value || 'auto';
            const crop = document.getElementById('section-crop-mode')?.value || 'original';
            const cropGroup = document.getElementById('section-crop-group');
            const cutSelect = document.getElementById('section-cut-mode');
            if (cropGroup) cropGroup.style.display = preset === 'mp3' ? 'none' : '';
            if (cutSelect && cutSelect.closest('.form-group')) {
                cutSelect.closest('.form-group').style.display = preset === 'mp3' ? 'none' : '';
            }
            if (preset === 'mp3') btnLabel = 'Download Audio Clip (MP3)';
            else if (crop === 'vertical_crop' || crop === 'vertical_blur') btnLabel = 'Download 9:16 Vertical Clip';
        } else if (activeTabId === 'tab-yt-thumbnail') {
            const rawTime = document.getElementById('thumb-timestamp')?.value.trim();
            const isZero = !rawTime || rawTime === '0' || rawTime === '00:00:00' || rawTime === '0:00' || rawTime === '00:00';
            btnLabel = isZero ? 'Download Default Cover (HD)' : `Download Frame (${rawTime})`;
        } else if (activeTabId === 'tab-yt-tags') {
            const mode = document.querySelector('input[name="analysis-mode"]:checked')?.value || 'tags';
            btnLabel = mode === 'transcript' ? 'Generate AI Transcript' : 'Extract Tags & Metadata';
        } else if (activeTabId === 'tab-ai-image') {
            const wf = document.getElementById('ai-img-workflow')?.value || 'auto';
            const hasRef = Array.isArray(window.__aiReferences) && window.__aiReferences.length > 0;
            const isCf = window.__aiImageProvider === 'cloudflare';
            const suffix = isCf ? ' (Cloudflare)' : '';
            if (!hasRef || wf === 'txt2img') btnLabel = `Generate Image${suffix}`;
            else if (wf === 'edit') btnLabel = `Edit Reference Image${suffix}`;
            else if (wf === 'img2img' && !isCf) btnLabel = 'Redraw Reference Image';
            else btnLabel = `Generate From Reference${suffix}`;
        }
        actionBtn.querySelector('span').textContent = btnLabel;
    }

    function syncMediaStageEmptyVisibility() {
        const emptyStage = document.getElementById('media-stage-empty');
        if (!emptyStage) return;
        const playerVisible = Boolean(mediaPlayerCard && !mediaPlayerCard.classList.contains('hidden'));
        const isAiStage = activeTabId === 'tab-ai-image';
        emptyStage.classList.toggle('hidden', playerVisible || isAiStage);
    }

    function updateBatchQueueBadges() {
        const count = rangesListUl ? rangesListUl.querySelectorAll('.range-item').length : 0;
        const navBadge = document.getElementById('nav-batch-count-badge');
        const modeBadge = document.getElementById('vod-batch-count-badge');
        const emptyHint = document.getElementById('ranges-empty-hint');
        if (navBadge) {
            navBadge.textContent = String(count);
            navBadge.classList.toggle('hidden', count === 0);
        }
        if (modeBadge) {
            modeBadge.textContent = String(count);
            modeBadge.classList.toggle('hidden', count === 0);
        }
        if (emptyHint) {
            emptyHint.classList.toggle('hidden', count > 0);
        }
    }

    window.toggleStudioSidebar = function() {
        const ws = document.getElementById('studio-workspace');
        if (!ws) return;
        if (window.innerWidth <= 900) {
            ws.classList.toggle('mobile-sidebar-open');
        } else {
            const collapsed = ws.classList.toggle('sidebar-collapsed');
            try { localStorage.setItem('ult_sidebar_collapsed', collapsed ? '1' : '0'); } catch (e) {}
        }
    };

    window.closeMobileSidebar = function() {
        document.getElementById('studio-workspace')?.classList.remove('mobile-sidebar-open');
    };

    // Restore persisted desktop sidebar collapse state
    if (window.innerWidth > 900 && localStorage.getItem('ult_sidebar_collapsed') === '1') {
        document.getElementById('studio-workspace')?.classList.add('sidebar-collapsed');
    }

    window.loadStageQuickUrl = function() {
        const stageInput = document.getElementById('stage-quick-url');
        const raw = (stageInput?.value || '').trim();
        if (!raw) {
            stageInput?.focus();
            return;
        }
        const urlTabs = {
            'tab-quick-download': 'quick-url',
            'tab-section-clipper': 'section-url',
            'tab-multi-section': 'multi-url',
            'tab-emote-fetcher': 'emote-url',
            'tab-silence-cutter': 'silence-url',
            'tab-yt-tags': 'tags-url',
            'tab-yt-thumbnail': 'thumb-url'
        };
        let targetTab = activeTabId;
        let targetInputId = urlTabs[targetTab];
        if (!targetInputId) {
            targetTab = 'tab-section-clipper';
            targetInputId = 'section-url';
            activateTab(targetTab);
        }
        const destInput = document.getElementById(targetInputId);
        if (destInput) {
            destInput.value = raw;
            destInput.dispatchEvent(new Event('input'));
            destInput.dispatchEvent(new Event('change'));
        }
        if (typeof embedVideoPlayer === 'function') {
            embedVideoPlayer(raw, 'auto');
        }
        if (stageInput) stageInput.value = '';
    };

    window.pasteIntoStageQuickUrl = async function() {
        const stageInput = document.getElementById('stage-quick-url');
        if (!stageInput) return;
        try {
            const text = await navigator.clipboard.readText();
            if (text && text.trim()) {
                stageInput.value = text.trim();
                loadStageQuickUrl();
            }
        } catch (e) {
            stageInput.focus();
            logToConsole('[Clipboard] Press Ctrl+V inside the Stage URL box to paste and load.', 'info');
        }
    };

    document.getElementById('stage-quick-url')?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            loadStageQuickUrl();
        }
    });

    function activateTab(targetTabId) {
        if (typeof stopClipPreviewLoop === 'function' && activeTabId !== targetTabId) {
            stopClipPreviewLoop(false);
        }
        const isVodStudio = targetTabId === 'tab-section-clipper' || targetTabId === 'tab-multi-section';
        const sidebarMatchId = isVodStudio ? 'tab-section-clipper' : targetTabId;

        navTabs.forEach(t => {
            const match = t.getAttribute('data-tab') === sidebarMatchId;
            t.classList.toggle('active', match);
        });
        toolViews.forEach(v => v.classList.remove('active'));

        // Sync URL seamlessly between Single Clip and Batch Queue inside VOD Clip Studio
        const sUrlEl = document.getElementById('section-url');
        const mUrlEl = document.getElementById('multi-url');
        if (targetTabId === 'tab-multi-section' && sUrlEl && mUrlEl && sUrlEl.value.trim() && !mUrlEl.value.trim()) {
            mUrlEl.value = sUrlEl.value.trim();
        } else if (targetTabId === 'tab-section-clipper' && sUrlEl && mUrlEl && mUrlEl.value.trim() && !sUrlEl.value.trim()) {
            sUrlEl.value = mUrlEl.value.trim();
            sUrlEl.dispatchEvent(new Event('input'));
        }

        activeTabId = targetTabId;
        const viewTarget = document.getElementById(activeTabId);
        if (viewTarget) viewTarget.classList.add('active');

        const vodSwitcher = document.getElementById('vod-mode-switcher');
        if (vodSwitcher) {
            vodSwitcher.classList.toggle('hidden', !isVodStudio);
            vodSwitcher.querySelectorAll('.vod-mode-btn').forEach(btn => {
                btn.classList.toggle('active', btn.dataset.vodMode === activeTabId);
            });
        }

        if (mobileToolDropdown && mobileToolDropdown.value !== activeTabId) {
            mobileToolDropdown.value = activeTabId;
        }

        // Auto-sync active link into Tags & Transcript or Emote Fetcher if empty so user doesn't have to re-paste
        if (activeTabId === 'tab-yt-tags') {
            const tagsInput = document.getElementById('tags-url');
            if (tagsInput && !tagsInput.value.trim()) {
                const candidate = getPreferredActiveUrl();
                if (candidate && /^https?:\/\//i.test(candidate)) {
                    tagsInput.value = candidate;
                }
            }
        } else if (activeTabId === 'tab-emote-fetcher') {
            const emoteInput = document.getElementById('emote-url');
            const candidate = getPreferredActiveUrl();
            if (emoteInput && !emoteInput.value.trim() && candidate && /^https?:\/\//i.test(candidate)) {
                emoteInput.value = candidate;
            }
            if (typeof syncEmoteRangeFromTimeline === 'function') {
                const eStart = document.getElementById('emote-start');
                const eEnd = document.getElementById('emote-end');
                if (eStart && eEnd && eStart.value === '00:00:00' && eEnd.value === '00:02:00') {
                    const sVal = document.getElementById('section-start')?.value.trim();
                    const endVal = document.getElementById('section-end')?.value.trim();
                    if (sVal && endVal && (sVal !== '00:00:00' || endVal !== '00:01:00')) {
                        eStart.value = sVal;
                        eEnd.value = endVal;
                    }
                }
            }
        }

        const aiStageCard = document.getElementById('ai-image-stage-card');
        if (aiStageCard) {
            aiStageCard.classList.toggle('hidden', activeTabId !== 'tab-ai-image');
        }
        if (activeTabId === 'tab-ai-image' && typeof window.onAiImageTabActivated === 'function') {
            window.onAiImageTabActivated();
        }

        const meta = tabMetadata[activeTabId];
        if (meta) {
            tabTitle.textContent = meta.title;
            optionBadge.textContent = (activeTabId === 'tab-ai-image' && window.__aiImageProvider === 'cloudflare')
                ? 'Cloudflare 24/7'
                : meta.optionBadge;
            const iconCls = meta.icon.includes(' ') ? meta.icon : `fa-solid ${meta.icon}`;
            headerIcon.className = `${iconCls} header-icon`;
            const crumbLabel = document.getElementById('topbar-active-tool-label');
            const crumbIcon = document.getElementById('topbar-crumb-icon');
            if (crumbLabel) crumbLabel.textContent = `${meta.title}${isVodStudio ? ` · ${meta.optionBadge}` : ''}`;
            if (crumbIcon) crumbIcon.className = iconCls;
        }

        closeMobileSidebar();
        updateActionBtnForTab();
        updateGeneratedCommand();
        if (typeof checkMediaUrlInput === 'function') {
            checkMediaUrlInput();
        }
        if (typeof renderClipTimeline === 'function') {
            renderClipTimeline();
        }
        syncMediaStageEmptyVisibility();
    }
    window.activateTab = activateTab;

    // --- Tab Switching Logic ---
    navTabs.forEach(tab => {
        tab.addEventListener('click', () => {
            activateTab(tab.getAttribute('data-tab'));
        });
    });

    if (mobileToolDropdown) {
        mobileToolDropdown.addEventListener('change', () => {
            activateTab(mobileToolDropdown.value);
        });
    }

    // --- Kick vs YT Detection ---
    const sectionUrlInput = document.getElementById('section-url');
    const platformIndicator = document.getElementById('platform-detect-indicator');
    
    if (sectionUrlInput) {
        sectionUrlInput.addEventListener('input', () => {
            const url = sectionUrlInput.value.trim().toLowerCase();
            if (url.includes('kick.com/videos') || /kick\.com\/[\w-]+\/videos\//.test(url)) {
                platformIndicator.innerHTML = '<i class="fa-solid fa-bolt" style="color: #22c55e;"></i> <strong>Kick VOD Detected!</strong> Format auto-optimization & postprocessing enabled.';
                platformIndicator.style.borderColor = '#22c55e';
            } else if (url.includes('kick.com') && url.includes('clip')) {
                platformIndicator.innerHTML = '<i class="fa-solid fa-bolt" style="color: #22c55e;"></i> <strong>Kick Clip Detected!</strong> Format auto-optimization enabled.';
                platformIndicator.style.borderColor = '#22c55e';
            } else if (url.includes('twitch.tv')) {
                platformIndicator.innerHTML = '<i class="fa-brands fa-twitch" style="color: #9146ff;"></i> <strong>Twitch Video Detected!</strong> Use the player to mark start/end times.';
                platformIndicator.style.borderColor = '#9146ff';
            } else if (url.includes('youtube.com') || url.includes('youtu.be')) {
                platformIndicator.innerHTML = '<i class="fa-brands fa-youtube" style="color: #ef4444;"></i> <strong>YouTube Video Detected!</strong> Direct timestamp cutting active.';
                platformIndicator.style.borderColor = '#ef4444';
            } else if (url) {
                platformIndicator.innerHTML = '<i class="fa-solid fa-globe"></i> General Media URL detected.';
                platformIndicator.style.borderColor = 'var(--border-color)';
            } else {
                platformIndicator.innerHTML = '<i class="fa-solid fa-circle-info"></i> Paste a URL above to auto-detect Kick VOD vs YouTube parameters.';
                platformIndicator.style.borderColor = 'var(--border-color)';
            }
            updateGeneratedCommand();
        });
    }

    // --- Live Section Clip Duration Calculator ---
    const sectionStartInput = document.getElementById('section-start');
    const sectionEndInput = document.getElementById('section-end');
    const sectionDurationText = document.getElementById('section-duration-text');
    const sectionRangePreview = document.getElementById('section-range-preview');
    const sectionDurationCard = document.getElementById('section-duration-card');

    function parseTimestampToSeconds(str) {
        if (!str) return 0;
        const clean = str.trim().replace(/^[^0-9:]/, '');
        const parts = clean.split(':').map(Number);
        if (parts.length === 3) return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
        if (parts.length === 2) return (parts[0] || 0) * 60 + (parts[1] || 0);
        return parseFloat(clean) || 0;
    }

    function formatDurationHuman(totalSec) {
        if (totalSec <= 0) return '0s';
        const h = Math.floor(totalSec / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = Math.floor(totalSec % 60);
        const parts = [];
        if (h > 0) parts.push(`${h}h`);
        if (m > 0 || h > 0) parts.push(`${m}m`);
        parts.push(`${s}s`);
        return parts.join(' ');
    }

    function estimateSectionClipSize(durationSec, preset) {
        if (!durationSec || durationSec <= 0) return '';
        const mbpsByPreset = {
            auto: 8.0,
            compat: 6.0,
            '1080p': 6.0,
            '720p': 3.0,
            '480p': 1.4,
            mp3: 0.32
        };
        const mbps = mbpsByPreset[preset] || 6.0;
        const estMB = (durationSec * mbps) / 8;
        if (estMB < 1) return `~${Math.max(50, Math.round(estMB * 1024))} KB`;
        if (estMB >= 1024) return `~${(estMB / 1024).toFixed(2)} GB`;
        return `~${Math.round(estMB)} MB`;
    }

    function updateSectionDurationDisplay() {
        if (!sectionStartInput || !sectionEndInput) return;

        const startSec = parseTimestampToSeconds(sectionStartInput.value);
        const endSec = parseTimestampToSeconds(sectionEndInput.value);
        const durationSec = endSec - startSec;
        const preset = document.getElementById('section-format-preset')?.value || 'auto';
        const cutMode = document.getElementById('section-cut-mode')?.value || 'fast';
        const cropMode = document.getElementById('section-crop-mode')?.value || 'original';
        const estSizeEl = document.getElementById('section-est-size');
        const advisoryEl = document.getElementById('section-encode-advisory');
        const advisoryText = document.getElementById('section-encode-advisory-text');
        const miniFill = document.getElementById('section-mini-range-fill');
        const miniPlayhead = document.getElementById('section-mini-playhead');

        if (endSec > startSec) {
            const hhmmss = formatSecondsToHHMMSS(durationSec);
            const human = formatDurationHuman(durationSec);
            const label = `${hhmmss} (${human})`;
            if (sectionDurationText) sectionDurationText.textContent = label;
            if (sectionRangePreview) sectionRangePreview.textContent = `${sectionStartInput.value.trim()} → ${sectionEndInput.value.trim()}`;
            if (sectionDurationCard) sectionDurationCard.classList.remove('invalid');
            if (estSizeEl) {
                estSizeEl.textContent = estimateSectionClipSize(durationSec, preset);
                estSizeEl.style.display = '';
            }

            if (advisoryEl && advisoryText) {
                const isReencode = preset !== 'mp3' && (cutMode === 'exact' || cropMode !== 'original');
                if (isReencode && durationSec >= 600) {
                    const reason = cropMode !== 'original' ? '9:16 Vertical render' : 'Exact Frame Cut';
                    advisoryText.textContent = `${reason} re-encodes ${human} of video on CPU and may take a few minutes. Switch to Fast Stream Copy for instant cuts.`;
                    advisoryEl.classList.remove('hidden');
                } else {
                    advisoryEl.classList.add('hidden');
                }
            }

            if (miniFill) {
                const totalDur = (typeof getPlayerDuration === 'function' ? getPlayerDuration() : 0) || Math.max(endSec, 60);
                const leftPct = Math.min(100, Math.max(0, (startSec / totalDur) * 100));
                const widthPct = Math.min(100 - leftPct, Math.max(1.5, ((endSec - startSec) / totalDur) * 100));
                miniFill.style.left = `${leftPct}%`;
                miniFill.style.width = `${widthPct}%`;
                if (miniPlayhead && typeof getPlayerCurrentTime === 'function') {
                    const curPct = Math.min(100, Math.max(0, (getPlayerCurrentTime() / totalDur) * 100));
                    miniPlayhead.style.left = `${curPct}%`;
                }
            }
        } else {
            if (sectionDurationText) sectionDurationText.textContent = 'Invalid time range';
            if (sectionRangePreview) sectionRangePreview.textContent = 'End time must be after start time';
            if (sectionDurationCard) sectionDurationCard.classList.add('invalid');
            if (estSizeEl) estSizeEl.style.display = 'none';
            if (advisoryEl) advisoryEl.classList.add('hidden');
        }

        if (typeof renderClipTimeline === 'function') {
            renderClipTimeline();
        }
    }

    function syncSectionTimesToTranscript() {
        if (!sectionStartInput || !sectionEndInput || !transcriptStartInput || !transcriptEndInput) return;
        const sVal = sectionStartInput.value.trim();
        const eVal = sectionEndInput.value.trim();
        if (sVal) transcriptStartInput.value = sVal;
        if (eVal) transcriptEndInput.value = eVal;
        document.querySelectorAll('.transcript-preset-pill').forEach(p => p.classList.remove('active'));
        updateTranscriptDurationDisplay();
    }

    if (sectionStartInput) {
        sectionStartInput.addEventListener('input', (e) => {
            if (e && e.isTrusted) {
                manualStartEditActive = true;
                if (typeof setPlayerBrowseSyncMode === 'function' && playerBrowseSyncMode !== 'off') {
                    setPlayerBrowseSyncMode('off', { silent: true });
                }
            }
            updateSectionDurationDisplay();
            syncSectionTimesToTranscript();
            updateGeneratedCommand();
        });
    }
    if (sectionEndInput) {
        sectionEndInput.addEventListener('input', (e) => {
            if (e && e.isTrusted) {
                manualStartEditActive = true;
                if (typeof setPlayerBrowseSyncMode === 'function' && playerBrowseSyncMode !== 'off') {
                    setPlayerBrowseSyncMode('off', { silent: true });
                }
            }
            updateSectionDurationDisplay();
            syncSectionTimesToTranscript();
            updateGeneratedCommand();
        });
    }
    ['section-format-preset', 'section-cut-mode', 'section-crop-mode'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('change', () => updateSectionDurationDisplay());
    });

    // --- Live Transcript Range Duration, Platform Detection & AI Engine ---
    const transcriptStartInput = document.getElementById('transcript-start');
    const transcriptEndInput = document.getElementById('transcript-end');
    const transcriptDurationBadge = document.getElementById('transcript-duration-badge');
    const transcriptPlatformBadge = document.getElementById('transcript-platform-badge');
    const transcriptEngineHint = document.getElementById('transcript-engine-hint');
    const btnEngineWhisper = document.getElementById('btn-engine-whisper');
    const btnEngineCaptions = document.getElementById('btn-engine-captions');
    const tagsUrlField = document.getElementById('tags-url');
    let selectedTranscriptEngine = 'whisper';

    function detectTranscriptPlatform(url) {
        const u = String(url || '').trim().toLowerCase();
        if (!u) return null;
        if (u.includes('youtube.com') || u.includes('youtu.be')) {
            return { key: 'youtube', label: 'YouTube', icon: 'fa-brands fa-youtube', cls: 'plat-youtube', isYouTube: true };
        }
        if (u.includes('twitch.tv')) {
            const isClip = u.includes('clips.twitch.tv/') || u.includes('/clip/');
            return { key: isClip ? 'twitch_clip' : 'twitch_vod', label: isClip ? 'Twitch Clip' : 'Twitch VOD', icon: 'fa-brands fa-twitch', cls: 'plat-twitch', isYouTube: false };
        }
        if (u.includes('kick.com')) {
            const isClip = u.includes('/clips/') || u.includes('clip=');
            return { key: isClip ? 'kick_clip' : 'kick_vod', label: isClip ? 'Kick Clip' : 'Kick VOD', icon: 'fa-solid fa-bolt', cls: 'plat-kick', isYouTube: false };
        }
        return null;
    }

    function updateTranscriptPlatformUI() {
        const url = tagsUrlField ? tagsUrlField.value.trim() : '';
        const plat = detectTranscriptPlatform(url);

        if (transcriptPlatformBadge) {
            if (plat) {
                transcriptPlatformBadge.className = `transcript-platform-badge ${plat.cls}`;
                transcriptPlatformBadge.innerHTML = `<i class="${plat.icon}"></i> ${plat.label}`;
            } else {
                transcriptPlatformBadge.className = 'transcript-platform-badge hidden';
                transcriptPlatformBadge.innerHTML = '';
            }
        }

        const captionsAllowed = !plat || plat.isYouTube;
        if (btnEngineCaptions) {
            btnEngineCaptions.disabled = !captionsAllowed;
            if (!captionsAllowed && selectedTranscriptEngine === 'captions') {
                selectedTranscriptEngine = 'whisper';
            }
        }
        if (btnEngineWhisper && btnEngineCaptions) {
            btnEngineWhisper.classList.toggle('active', selectedTranscriptEngine === 'whisper');
            btnEngineCaptions.classList.toggle('active', selectedTranscriptEngine === 'captions');
        }

        if (transcriptEngineHint) {
            if (plat && !plat.isYouTube) {
                transcriptEngineHint.innerHTML = `<i class="fa-solid fa-circle-info"></i> <strong>${plat.label} detected:</strong> uses optimized ${plat.label.startsWith('Twitch') ? 'Twitch Audio-Only' : 'Kick Direct'} stream + Whisper AI voice speaker colors. Click any timestamp to jump.`;
            } else if (selectedTranscriptEngine === 'captions') {
                transcriptEngineHint.innerHTML = `<i class="fa-solid fa-circle-info"></i> <strong>Fast YT Captions:</strong> grabs full YouTube timed captions in 1-2s and parses <code>&gt;&gt;</code> speaker turns. Switch to <strong>Whisper AI + Speakers</strong> for voice-based speaker colors.`;
            } else {
                transcriptEngineHint.innerHTML = `<i class="fa-solid fa-circle-info"></i> <strong>Whisper AI + Speakers</strong> listens to voices on YouTube, Twitch &amp; Kick and highlights each speaker in a different color. Click any timestamp to jump, or click a speaker pill to filter/rename.`;
            }
        }

        updateTranscriptDurationDisplay();
    }

    window.setTranscriptEngine = function(engine) {
        const plat = detectTranscriptPlatform(tagsUrlField?.value);
        if (engine === 'captions' && plat && !plat.isYouTube) {
            logToConsole(`[Info] ${plat.label} uses Whisper AI (Fast YT Captions only applies to YouTube links).`, 'info');
            return;
        }
        selectedTranscriptEngine = engine === 'captions' ? 'captions' : 'whisper';
        updateTranscriptPlatformUI();
    };

    window.rerunTranscriptWithWhisper = function() {
        selectedTranscriptEngine = 'whisper';
        const detectBox = document.getElementById('transcript-detect-speakers');
        if (detectBox) detectBox.checked = true;
        updateTranscriptPlatformUI();
        if (btnExecuteCmd && !btnExecuteCmd.disabled) {
            btnExecuteCmd.click();
        }
    };

    function updateTranscriptDurationDisplay() {
        if (!transcriptStartInput || !transcriptEndInput || !transcriptDurationBadge) return;

        const startVal = transcriptStartInput.value.trim();
        const endVal = transcriptEndInput.value.trim();

        if (!startVal && !endVal) {
            const label = selectedTranscriptEngine === 'captions'
                ? 'Auto (Instant Full YT Subs)'
                : 'Default (Whisper AI · 60s)';
            transcriptDurationBadge.innerHTML = `<i class="fa-solid fa-bolt"></i> ${label}`;
            transcriptDurationBadge.className = 'badge-duration valid';
            return;
        }
        if (endVal.toLowerCase() === 'full') {
            transcriptDurationBadge.innerHTML = '<i class="fa-solid fa-infinity"></i> Full Stream';
            transcriptDurationBadge.className = 'badge-duration valid';
            return;
        }

        const startSec = parseTimestampToSeconds(startVal || '00:00:00');
        const endSec = parseTimestampToSeconds(endVal);

        if (endSec > startSec) {
            const durationSec = endSec - startSec;
            const hhmmss = formatSecondsToHHMMSS(durationSec);
            const human = formatDurationHuman(durationSec);
            transcriptDurationBadge.innerHTML = `<i class="fa-solid fa-stopwatch"></i> Total: ${hhmmss} (${human})`;
            transcriptDurationBadge.className = 'badge-duration valid';
        } else {
            transcriptDurationBadge.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> End must be > Start';
            transcriptDurationBadge.className = 'badge-duration invalid';
        }
    }

    if (tagsUrlField) {
        tagsUrlField.addEventListener('input', updateTranscriptPlatformUI);
        tagsUrlField.addEventListener('change', updateTranscriptPlatformUI);
    }

    window.setTranscriptPreset = function(preset) {
        if (!transcriptStartInput || !transcriptEndInput) return;
        document.querySelectorAll('.transcript-preset-pill').forEach(p => p.classList.remove('active'));

        const playerSec = typeof getPlayerCurrentTime === 'function' ? Math.floor(getPlayerCurrentTime() || 0) : 0;
        const typedStartSec = transcriptStartInput.value.trim() ? Math.floor(parseTimestampToSeconds(transcriptStartInput.value)) : 0;
        const baseStartSec = playerSec > 0 ? playerSec : typedStartSec;

        if (preset === '30s') {
            transcriptStartInput.value = formatSecondsToHHMMSS(baseStartSec);
            transcriptEndInput.value = formatSecondsToHHMMSS(baseStartSec + 30);
        } else if (preset === '1m' || preset === 'auto') {
            transcriptStartInput.value = formatSecondsToHHMMSS(baseStartSec);
            transcriptEndInput.value = formatSecondsToHHMMSS(baseStartSec + 60);
        } else if (preset === '2m') {
            transcriptStartInput.value = formatSecondsToHHMMSS(baseStartSec);
            transcriptEndInput.value = formatSecondsToHHMMSS(baseStartSec + 120);
        } else if (preset === 'full') {
            transcriptStartInput.value = baseStartSec > 0 ? formatSecondsToHHMMSS(baseStartSec) : '';
            transcriptEndInput.value = 'Full';
        }

        // Mark active pill
        const activeBtn = Array.from(document.querySelectorAll('.transcript-preset-pill')).find(b => b.getAttribute('onclick')?.includes(`'${preset}'`));
        if (activeBtn) activeBtn.classList.add('active');

        updateTranscriptDurationDisplay();
        updateGeneratedCommand();
    };

    window.syncTranscriptRangeFromClipper = function() {
        if (!sectionStartInput || !sectionEndInput || !transcriptStartInput || !transcriptEndInput) return;
        transcriptStartInput.value = sectionStartInput.value.trim() || '00:00:00';
        transcriptEndInput.value = sectionEndInput.value.trim() || '00:01:00';
        document.querySelectorAll('.transcript-preset-pill').forEach(p => p.classList.remove('active'));
        updateTranscriptDurationDisplay();
        updateGeneratedCommand();
        logToConsole(`[Sync] Imported section range: ${transcriptStartInput.value} → ${transcriptEndInput.value} to Transcript Analyzer`, 'info');
    };

    if (transcriptStartInput) {
        transcriptStartInput.addEventListener('input', (e) => {
            if (e && e.isTrusted) manualStartEditActive = true;
            document.querySelectorAll('.transcript-preset-pill').forEach(p => p.classList.remove('active'));
            updateTranscriptDurationDisplay();
            updateGeneratedCommand();
        });
    }
    if (transcriptEndInput) {
        transcriptEndInput.addEventListener('input', (e) => {
            if (e && e.isTrusted) manualStartEditActive = true;
            document.querySelectorAll('.transcript-preset-pill').forEach(p => p.classList.remove('active'));
            updateTranscriptDurationDisplay();
            updateGeneratedCommand();
        });
    }

    // --- Range Builder for Multi-Section ---
    const newRangeInput = document.getElementById('new-range-input');
    const btnAddRange = document.getElementById('btn-add-range');
    const btnClearRanges = document.getElementById('btn-clear-ranges');
    const rangesListUl = document.getElementById('ranges-list-ul');
    const btnMultiFromPlayer = document.getElementById('btn-multi-from-player');

    function addRangeToList(rawVal) {
        const val = (rawVal || '').trim();
        if (!val || !rangesListUl) return;
        const existing = Array.from(rangesListUl.querySelectorAll('.range-item')).some(li => li.dataset.range === val);
        if (existing) {
            logToConsole(`[Multi-Section] Range ${val} is already queued.`, 'info');
            return;
        }
        
        const li = document.createElement('li');
        li.className = 'range-item';
        li.dataset.range = val;
        li.innerHTML = `<span style="cursor:pointer;" title="Click to load this range into the timeline & jump player"><i class="fa-regular fa-bookmark"></i> ${escapeHtml(val)}</span>
                        <button type="button" class="btn-remove-range" onclick="removeRangeItem(this)"><i class="fa-solid fa-xmark"></i></button>`;
        li.querySelector('span')?.addEventListener('click', () => {
            const parts = val.split('-');
            if (parts.length === 2 && sectionStartInput && sectionEndInput) {
                sectionStartInput.value = parts[0].trim();
                sectionEndInput.value = parts[1].trim();
                updateSectionDurationDisplay();
                updateGeneratedCommand();
                if (typeof seekPlayerTo === 'function') seekPlayerTo(parseTimestampToSeconds(parts[0]), false);
            }
        });
        rangesListUl.appendChild(li);
        if (newRangeInput) newRangeInput.value = '';
        updateBatchQueueBadges();
        updateGeneratedCommand();
        if (typeof renderClipTimeline === 'function') renderClipTimeline();
    }

    if (btnAddRange && newRangeInput) {
        btnAddRange.addEventListener('click', () => addRangeToList(newRangeInput.value));
        newRangeInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                addRangeToList(newRangeInput.value);
            }
        });
    }

    if (btnMultiFromPlayer) {
        btnMultiFromPlayer.addEventListener('click', () => {
            const html5Video = document.getElementById('direct-html5-player');
            const currentSec = typeof getPlayerCurrentTime === 'function' ? getPlayerCurrentTime() : 0;
            const hasPlayer = Boolean(html5Video || ytPlayerInstance || twitchPlayerInstance);
            if (!hasPlayer && currentSec <= 0) {
                logToConsole('[Multi-Section] Load and play a video in the player to capture timestamps directly.', 'system');
                return;
            }
            const startStr = formatSecondsToHHMMSS(currentSec);
            const endStr = formatSecondsToHHMMSS(currentSec + 60);
            if (newRangeInput) {
                newRangeInput.value = `${startStr}-${endStr}`;
                newRangeInput.focus();
            }
            logToConsole(`[Multi-Section] Captured player range: ${startStr}-${endStr} (Click Add to confirm)`, 'info');
        });
    }

    if (btnClearRanges) {
        btnClearRanges.addEventListener('click', () => {
            rangesListUl.innerHTML = '';
            updateBatchQueueBadges();
            updateGeneratedCommand();
            if (typeof renderClipTimeline === 'function') renderClipTimeline();
        });
    }

    window.removeRangeItem = function(btn) {
        btn.parentElement.remove();
        updateBatchQueueBadges();
        updateGeneratedCommand();
        if (typeof renderClipTimeline === 'function') renderClipTimeline();
    };

    window.queueCurrentSectionToMulti = function() {
        const sUrl = document.getElementById('section-url')?.value.trim();
        const startStr = (document.getElementById('section-start')?.value || '').trim();
        const endStr = (document.getElementById('section-end')?.value || '').trim();
        const startSec = parseTimestampToSeconds(startStr);
        const endSec = parseTimestampToSeconds(endStr);
        if (endSec <= startSec) {
            logToConsole('[Queue Clip] End time must be after Start time before queuing.', 'error');
            return;
        }
        const multiUrlInput = document.getElementById('multi-url');
        if (sUrl && multiUrlInput) {
            if (multiUrlInput.value.trim() && multiUrlInput.value.trim() !== sUrl && rangesListUl) {
                // Remove default placeholder sample items if switching to a real VOD
                const defaultPlaceholders = ['00:00:30-00:01:45', '00:05:10-00:06:00'];
                const items = Array.from(rangesListUl.querySelectorAll('.range-item'));
                if (items.length <= 2 && items.every(li => defaultPlaceholders.includes(li.dataset.range))) {
                    rangesListUl.innerHTML = '';
                }
            } else if (!multiUrlInput.value.trim() && rangesListUl) {
                const defaultPlaceholders = ['00:00:30-00:01:45', '00:05:10-00:06:00'];
                const items = Array.from(rangesListUl.querySelectorAll('.range-item'));
                if (items.length <= 2 && items.every(li => defaultPlaceholders.includes(li.dataset.range))) {
                    rangesListUl.innerHTML = '';
                }
            }
            multiUrlInput.value = sUrl;
        }
        const rangeStr = `${formatSecondsToHHMMSS(startSec)}-${formatSecondsToHHMMSS(endSec)}`;
        addRangeToList(rangeStr);
        const count = rangesListUl ? rangesListUl.querySelectorAll('.range-item').length : 1;
        logToConsole(`[Queue Clip] Pinned marker #${count} (${rangeStr}) onto the timeline & Multi-Section batch list! Switch to Multi-Section tab to batch-download all ${count} clips.`, 'success');
    };

    // --- Title Sanitizer & Auto-Fetch Helper ---
    function sanitizeFilename(str) {
        if (!str) return '';
        return str.replace(/[\\/:*?"<>|$]/g, '_').replace(/\s+/g, ' ').trim();
    }

    const titleFetchCache = new Map();
    const fetchDebounceTimers = {};

    window.fetchTitleForField = async function(urlInputId, titleInputId, statusBadgeId, autoTriggered = false) {
        const urlElem = document.getElementById(urlInputId);
        const titleElem = document.getElementById(titleInputId);
        const statusElem = document.getElementById(statusBadgeId);

        if (!urlElem || !titleElem) return;

        const url = urlElem.value.trim();
        if (!url || !/^https?:\/\//i.test(url)) {
            if (!autoTriggered && statusElem) {
                statusElem.textContent = 'Please enter a valid URL first';
                statusElem.className = 'fetch-status-badge error';
            }
            return;
        }

        // Check cache
        if (titleFetchCache.has(url)) {
            const cachedTitle = titleFetchCache.get(url);
            titleElem.value = cachedTitle;
            titleElem.dataset.autoFetched = 'true';
            if (statusElem) {
                statusElem.textContent = '✓ Title loaded from cache';
                statusElem.className = 'fetch-status-badge success';
            }
            updateGeneratedCommand();
            return;
        }

        if (statusElem) {
            statusElem.textContent = '⚡ Fetching title...';
            statusElem.className = 'fetch-status-badge loading';
        }

        const fetchBtn = titleElem.parentElement ? titleElem.parentElement.querySelector('.btn-fetch-title') : null;
        if (fetchBtn) fetchBtn.classList.add('fetching');

        try {
            // Try Node.js backend API
            const response = await fetch('/api/fetch-title', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url })
            });

            if (response.ok) {
                const data = await response.json();
                if (data.duration && Number(data.duration) > 0 && url === getPreferredActiveUrl()) {
                    knownMediaDuration = Math.floor(Number(data.duration));
                    knownMediaDurationUrl = url;
                    if (typeof renderClipTimeline === 'function') renderClipTimeline();
                }
                if (data.success && data.title) {
                    titleElem.value = data.title;
                    titleElem.dataset.autoFetched = 'true';
                    titleFetchCache.set(url, data.title);
                    if (statusElem) {
                        statusElem.textContent = '✓ Auto-fetched title!';
                        statusElem.className = 'fetch-status-badge success';
                    }
                    logToConsole(`[Metadata] Auto-fetched clip title: "${data.title}"`, 'success');
                    updateGeneratedCommand();
                    return;
                }
            }

            // Fallback: oEmbed for YouTube / Vimeo
            const oembedUrl = `https://noembed.com/embed?url=${encodeURIComponent(url)}`;
            const oembedRes = await fetch(oembedUrl);
            if (oembedRes.ok) {
                const oembedData = await oembedRes.json();
                if (oembedData.title) {
                    titleElem.value = oembedData.title;
                    titleElem.dataset.autoFetched = 'true';
                    titleFetchCache.set(url, oembedData.title);
                    if (statusElem) {
                        statusElem.textContent = '✓ Auto-fetched title!';
                        statusElem.className = 'fetch-status-badge success';
                    }
                    logToConsole(`[Metadata] Auto-fetched clip title: "${oembedData.title}"`, 'success');
                    updateGeneratedCommand();
                    return;
                }
            }

            if (statusElem) {
                statusElem.textContent = 'Manual title entry active';
                statusElem.className = 'fetch-status-badge';
            }
        } catch (err) {
            if (statusElem) {
                statusElem.textContent = 'Manual title entry active';
                statusElem.className = 'fetch-status-badge';
            }
        } finally {
            if (fetchBtn) fetchBtn.classList.remove('fetching');
        }
    };

    let metadataRequestSeq = 0;

    function isLikelyChannelTarget(rawInput) {
        const val = String(rawInput || '').trim();
        if (!val) return false;
        if (extractYtId(val)) return false;
        const low = val.toLowerCase();
        if (low.includes('twitch.tv') || low.includes('kick.com') || low.includes('tiktok.com')) return false;
        if (/(?:youtube\.com\/(?:@|channel\/|c\/|user\/))/i.test(val)) return true;
        if (/^https?:\/\//i.test(val)) {
            if (low.includes('youtube.com/') && !/\/(?:watch|shorts|live|embed|playlist|results)\b/i.test(val)) return true;
            return false;
        }
        return val.length >= 2;
    }

    window.lookupTagsInputNow = function() {
        const inputVal = document.getElementById('tags-url')?.value.trim();
        if (!inputVal) {
            logToConsole('[Metadata] Type a YouTuber name / @handle or paste a video/channel link first.', 'error');
            return;
        }
        window.fetchFullMetadataForUrl(inputVal, { explicit: true });
    };

    window.fetchFullMetadataForUrl = async function(rawInput, { explicit = false } = {}) {
        const input = String(rawInput || '').trim();
        if (!input) return;

        // ONLY fetch & display Tags & Metadata card when explicitly on the Tags tab!
        const activeTab = document.querySelector('.nav-tab.active')?.dataset.tab;
        if (activeTab !== 'tab-yt-tags') {
            const card = document.getElementById('extracted-results-card');
            if (card) card.classList.add('hidden');
            return;
        }

        const analysisMode = document.querySelector('input[name="analysis-mode"]:checked')?.value || 'tags';
        const isHttpUrl = /^https?:\/\//i.test(input);
        const isYouTubeUrl = input.toLowerCase().includes('youtube.com') || input.toLowerCase().includes('youtu.be');
        const isChannelInput = isLikelyChannelTarget(input);

        // When auto-fetching on typing, skip non-YouTube URLs (Twitch/Kick clips) or transcript-only plain text
        if (!explicit) {
            if (isHttpUrl && !isYouTubeUrl) {
                const card = document.getElementById('extracted-results-card');
                if (card) card.classList.add('hidden');
                return;
            }
            if (!isHttpUrl && (analysisMode !== 'tags' || input.length < 2)) {
                return;
            }
        }

        const reqId = ++metadataRequestSeq;
        if (explicit || isChannelInput) {
            logToConsole(`[Metadata] Looking up ${isChannelInput ? 'YouTube channel info & tags' : 'video tags & metadata'} for "${input}"...`, 'system');
        }

        try {
            const res = await fetch('/api/fetch-metadata', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: input })
            });
            const data = await res.json();
            if (reqId !== metadataRequestSeq) return; // Ignore stale response from older typing

            if (data.success && data.metadata) {
                renderExtractedMetadataResult(data);
                const m = data.metadata;
                const vCount = m.video_tags?.length || 0;
                const cCount = m.channel_tags?.length || 0;
                if (m.is_channel) {
                    logToConsole(`[Channel] Loaded "${m.title}" (${m.handle || m.channel_id}) — ${m.subscriber_count || 'YouTube'} · ${cCount} channel tags & ${vCount} recent upload tags.`, 'success');
                } else {
                    logToConsole(`[Metadata] Extracted ${vCount} video tags & ${cCount} channel tags from ${m.channel || 'YouTube'}.`, 'success');
                }
            } else if (explicit) {
                logToConsole(`[Error] ${data?.error || 'Could not load metadata for that input.'}`, 'error');
            }
        } catch (e) {
            if (reqId === metadataRequestSeq && explicit) {
                logToConsole('[Error] Failed to connect to metadata service.', 'error');
            }
            console.error('Metadata fetch error:', e);
        }
    };

    // Auto-fetch trigger configuration across inputs
    const titleFetchPairs = [
        { urlId: 'quick-url', titleId: 'quick-title', statusId: 'quick-title-status' },
        { urlId: 'section-url', titleId: 'section-title', statusId: 'section-title-status' },
        { urlId: 'silence-url', titleId: 'silence-title', statusId: 'silence-title-status' },
        { urlId: 'thumb-url', titleId: 'thumb-title', statusId: 'thumb-title-status' },
        { urlId: 'tags-url', titleId: null, statusId: null }
    ];

    titleFetchPairs.forEach(pair => {
        const urlElem = document.getElementById(pair.urlId);
        const titleElem = pair.titleId ? document.getElementById(pair.titleId) : null;
        const statusElem = pair.statusId ? document.getElementById(pair.statusId) : null;

        if (urlElem) {
            const handleUrlChange = () => {
                const url = urlElem.value.trim();
                const isTagsField = pair.urlId === 'tags-url';
                const isUrlLike = /^https?:\/\//i.test(url);
                if (!url) return;
                if (!isUrlLike && !isTagsField) return;
                if (isTagsField && !isUrlLike && url.length < 2) return;

                clearTimeout(fetchDebounceTimers[pair.urlId]);
                const delayMs = (isTagsField && !isUrlLike) ? 900 : 600;
                fetchDebounceTimers[pair.urlId] = setTimeout(() => {
                    if (titleElem && isUrlLike && (!titleElem.value.trim() || titleElem.dataset.autoFetched === 'true')) {
                        titleElem.dataset.autoFetched = 'true';
                        fetchTitleForField(pair.urlId, pair.titleId, pair.statusId, true);
                    }
                    if (isTagsField) {
                        window.fetchFullMetadataForUrl(url);
                    }
                    if (pair.urlId === 'thumb-url' && isUrlLike && typeof window.resetThumbnailToDefaultCover === 'function') {
                        window.resetThumbnailToDefaultCover();
                    }
                }, delayMs);
            };

            urlElem.addEventListener('input', handleUrlChange);
            if (pair.urlId === 'tags-url') {
                urlElem.addEventListener('keydown', (ev) => {
                    if (ev.key === 'Enter') {
                        ev.preventDefault();
                        clearTimeout(fetchDebounceTimers[pair.urlId]);
                        const val = urlElem.value.trim();
                        if (val) window.fetchFullMetadataForUrl(val, { explicit: true });
                    }
                });
            }
            // NOTE: do NOT add 'change' listener — pasteClipboard fires both 'input' and 'change'
            // which would trigger the debounce twice and log metadata twice
        }

        if (titleElem) {
            titleElem.addEventListener('input', () => {
                titleElem.dataset.autoFetched = 'false';
                if (statusElem) {
                    statusElem.textContent = 'Custom title set';
                    statusElem.className = 'fetch-status-badge';
                }
                updateGeneratedCommand();
            });
        }
    });

    // --- Channel VOD Browser (Section Clip Extractor) ---
    // Type a Twitch/Kick username -> list VODs / highlights / clips -> click one to load it as the section URL.
    const channelUsernameInput = document.getElementById('channel-username');
    const channelSearchBtn = document.getElementById('channel-search-btn');
    const channelVideosList = document.getElementById('channel-videos-list');
    const channelVideosStatus = document.getElementById('channel-videos-status');
    const channelPlatformToggle = document.getElementById('channel-platform-toggle');
    const channelTypeToggle = document.getElementById('channel-type-toggle');
    const channelHighlightsBtn = document.getElementById('channel-type-highlights');
    const channelRangeFilter = document.getElementById('channel-range-filter');
    const channelRangeToggle = document.getElementById('channel-range-toggle');
    const channelLoadMoreRow = document.getElementById('channel-load-more-row');
    const channelLoadMoreBtn = document.getElementById('channel-load-more-btn');
    const channelMediaVaultPanel = document.getElementById('channel-media-vault-panel');
    const channelVaultTitle = document.getElementById('channel-vault-title');
    const vaultCountBadge = document.getElementById('vault-count-badge');

    window.closeChannelVaultPanel = function() {
        if (channelMediaVaultPanel) {
            channelMediaVaultPanel.classList.add('hidden');
        }
    };

    let channelPlatform = 'twitch';
    let channelType = 'vods';
    let channelRange = 'all'; // Default to all time
    let channelPage = 1;
    let channelCursor = null;
    let channelHasMore = false;
    let currentLoadedVideos = [];
    let isLoadingMore = false;
    let channelRequestSeq = 0;
    let channelDebounceTimer = null;
    let lastChannelQueryKey = '';

    function setChannelStatus(text, cls = '') {
        if (!channelVideosStatus) return;
        channelVideosStatus.textContent = text;
        channelVideosStatus.className = `fetch-status-badge ${cls}`.trim();
    }

    function setActiveToggle(container, attr, value) {
        if (!container) return;
        container.querySelectorAll('button').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute(attr) === value);
        });
    }

    function formatRelativeDate(iso) {
        if (!iso) return '';
        const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
        if (isNaN(d)) return '';
        const days = Math.floor((Date.now() - d.getTime()) / 86400000);
        if (days <= 0) return 'today';
        if (days === 1) return 'yesterday';
        if (days < 30) return `${days} days ago`;
        return d.toLocaleDateString();
    }

    function formatViews(n) {
        if (n === null || n === undefined) return '';
        if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M views`;
        if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K views`;
        return `${n} views`;
    }

    function escapeAttr(text) {
        return escapeHtml(String(text || '')).replace(/"/g, '&quot;');
    }

    // Accept plain usernames as well as pasted channel links (twitch.tv/name, kick.com/name)
    function normalizeChannelInput(raw) {
        let val = (raw || '').trim();
        const linkMatch = val.match(/(?:https?:\/\/)?(?:www\.|m\.)?(twitch\.tv|kick\.com)\/([A-Za-z0-9_-]+)/i);
        if (linkMatch) {
            const detected = linkMatch[1].toLowerCase().startsWith('kick') ? 'kick' : 'twitch';
            if (detected !== channelPlatform) selectChannelPlatform(detected, false);
            val = linkMatch[2];
        }
        return val.replace(/^@/, '');
    }

    function selectChannelPlatform(platform, reload = true) {
        channelPlatform = platform;
        setActiveToggle(channelPlatformToggle, 'data-platform', platform);
        // Kick has no "highlights" concept - its equivalent is clips
        if (channelHighlightsBtn) channelHighlightsBtn.classList.toggle('hidden', platform === 'kick');
        if (platform === 'kick' && channelType === 'highlights') {
            selectChannelType('clips', false);
        }
        channelPage = 1;
        channelCursor = null;
        currentLoadedVideos = [];
        if (reload) loadChannelVideos(true);
    }

    function selectChannelType(type, reload = true) {
        channelType = type;
        setActiveToggle(channelTypeToggle, 'data-type', type);
        // Show range filter only for clips
        if (channelRangeFilter) {
            channelRangeFilter.classList.toggle('hidden', type !== 'clips');
        }
        channelPage = 1;
        channelCursor = null;
        currentLoadedVideos = [];
        if (reload) loadChannelVideos(true);
    }

    function selectChannelRange(range, reload = true) {
        channelRange = range;
        setActiveToggle(channelRangeToggle, 'data-range', range);
        channelPage = 1;
        channelCursor = null;
        currentLoadedVideos = [];
        if (reload) loadChannelVideos(true);
    }

    let channelPreviewMuted = true;
    const clipDirectUrlCache = new Map(); // slug -> direct MP4 url

    function setupThumbnailHoverPreview(thumbElem, video, platform, type) {
        if (!thumbElem || !video) return;

        let hoverTimer = null;
        let cycleTimer = null;
        let stopTimer = null;
        let resumeCycleTimer = null;
        let isScrubbing = false;
        let previewContainer = null;
        let hlsInstance = null;

        function cleanupPreview() {
            if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
            if (cycleTimer) { clearInterval(cycleTimer); cycleTimer = null; }
            if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
            if (resumeCycleTimer) { clearTimeout(resumeCycleTimer); resumeCycleTimer = null; }
            if (hlsInstance) {
                try { hlsInstance.destroy(); } catch (e) {}
                hlsInstance = null;
            }
            if (previewContainer && previewContainer.parentNode) {
                const vid = previewContainer.querySelector('video');
                if (vid) {
                    try {
                        vid.pause();
                        vid.removeAttribute('src');
                        vid.load();
                    } catch (e) {}
                }
                previewContainer.remove();
                previewContainer = null;
            }
        }

        thumbElem.addEventListener('mouseenter', () => {
            cleanupPreview();

            hoverTimer = setTimeout(() => {
                const isClip = type === 'clips' || /(?:clips\.twitch\.tv\/|twitch\.tv\/[^\/]+\/clip\/|\/clips\/)/i.test(video.url || '');
                const duration = Math.floor(video.duration || 0);

                // Build storyboard frames for VODs / Highlights
                let rawThumb = (video.thumbnail || '').replace(/%\{width\}x%\{height\}/gi, '640x360');
                let frames = [];

                if (rawThumb && /thumb\d+/i.test(rawThumb)) {
                    frames = [
                        rawThumb.replace(/thumb\d+/i, 'thumb0'),
                        rawThumb.replace(/thumb\d+/i, 'thumb1'),
                        rawThumb.replace(/thumb\d+/i, 'thumb2'),
                        rawThumb.replace(/thumb\d+/i, 'thumb3')
                    ];
                } else if (rawThumb) {
                    frames = [rawThumb];
                }

                previewContainer = document.createElement('div');
                previewContainer.className = 'channel-preview-container';

                if (isClip) {
                    // --- High-Performance Direct Clip HTML5 Video Preview (Twitch & Kick) ---
                    const clipMatch = (video.url || '').match(/(?:clips\.twitch\.tv\/|twitch\.tv\/[^\/]+\/clip\/|\/clips\/)([A-Za-z0-9_-]+)/i);
                    const slug = (clipMatch && clipMatch[1]) ? clipMatch[1] : (video.id || '');

                    previewContainer.innerHTML = `
                        <div class="channel-preview-badge"><i class="fa-solid fa-play"></i> Clip Preview</div>
                        <img class="channel-preview-frame" src="${escapeAttr(rawThumb)}" alt="Preview">
                        <video class="channel-preview-video" ${channelPreviewMuted ? 'muted' : ''} autoplay loop playsinline style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0; transition: opacity 0.25s ease;"></video>
                        <button type="button" class="channel-preview-vol-btn${channelPreviewMuted ? '' : ' unmuted'}" title="${channelPreviewMuted ? 'Turn on sound' : 'Mute sound'}">
                            <i class="fa-solid ${channelPreviewMuted ? 'fa-volume-xmark' : 'fa-volume-high'}"></i>
                        </button>
                        <div class="channel-preview-bar animated"></div>
                    `;

                    const videoElem = previewContainer.querySelector('video');
                    const posterImg = previewContainer.querySelector('.channel-preview-frame');
                    const volBtn = previewContainer.querySelector('.channel-preview-vol-btn');

                    if (volBtn && videoElem) {
                        volBtn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            channelPreviewMuted = !channelPreviewMuted;
                            videoElem.muted = channelPreviewMuted;
                            volBtn.classList.toggle('unmuted', !channelPreviewMuted);
                            volBtn.title = channelPreviewMuted ? 'Turn on sound' : 'Mute sound';
                            volBtn.innerHTML = `<i class="fa-solid ${channelPreviewMuted ? 'fa-volume-xmark' : 'fa-volume-high'}"></i>`;
                        });
                    }

                    function startClipPlayback(srcUrl) {
                        if (!videoElem || !srcUrl) return;

                        videoElem.oncanplay = () => {
                            videoElem.style.opacity = '1';
                        };

                        if (srcUrl.includes('.m3u8') && typeof Hls !== 'undefined' && Hls.isSupported()) {
                            try {
                                hlsInstance = new Hls({ enableWorker: false });
                                hlsInstance.loadSource(srcUrl);
                                hlsInstance.attachMedia(videoElem);
                                hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
                                    videoElem.play().catch(() => {});
                                });
                            } catch (hlsErr) {
                                videoElem.src = srcUrl;
                                videoElem.play().catch(() => {});
                            }
                        } else {
                            videoElem.src = srcUrl;
                            videoElem.play().catch(() => {});
                        }
                    }

                    if (platform === 'kick' && video.clip_url) {
                        startClipPlayback(video.clip_url);
                    } else if (clipDirectUrlCache.has(slug)) {
                        startClipPlayback(clipDirectUrlCache.get(slug));
                    } else if (slug && platform === 'twitch') {
                        fetch(`/api/clip-preview?platform=twitch&slug=${encodeURIComponent(slug)}`)
                            .then(r => r.json())
                            .then(data => {
                                if (data && data.success && data.previewUrl) {
                                    clipDirectUrlCache.set(slug, data.previewUrl);
                                    startClipPlayback(data.previewUrl);
                                }
                            })
                            .catch(() => {});
                    } else if (video.url) {
                        startClipPlayback(video.url);
                    }
                } else {
                    // --- Live Storyboard Scrub & Animated Preview (VODs / Highlights) ---
                    const initFrame = frames[0] || rawThumb;
                    const durationStr = duration > 0 ? `00:00:00 (0%)` : 'Preview';

                    previewContainer.innerHTML = `
                        <div class="channel-preview-badge"><i class="fa-solid fa-film"></i> Preview</div>
                        <div class="channel-preview-timestamp">${escapeHtml(durationStr)}</div>
                        <img class="channel-preview-frame" src="${escapeAttr(initFrame)}" alt="Preview">
                        <div class="channel-preview-bar"></div>
                    `;

                    const frameImg = previewContainer.querySelector('.channel-preview-frame');
                    const timeBadge = previewContainer.querySelector('.channel-preview-timestamp');
                    const bar = previewContainer.querySelector('.channel-preview-bar');

                    let currentFrameIdx = 0;
                    const validFrames = [initFrame];

                    // Preload additional storyboard frames and filter to valid ones
                    if (frames.length > 1) {
                        for (let i = 1; i < frames.length; i++) {
                            const fUrl = frames[i];
                            const testImg = new Image();
                            testImg.onload = () => {
                                if (!validFrames.includes(fUrl)) {
                                    validFrames.push(fUrl);
                                    validFrames.sort();
                                }
                            };
                            testImg.src = fUrl;
                        }
                    }

                    function setFrame(idx, percent = null) {
                        if (!validFrames.length || !frameImg) return;
                        currentFrameIdx = idx % validFrames.length;
                        frameImg.src = validFrames[currentFrameIdx];

                        const p = percent !== null ? percent : (currentFrameIdx / Math.max(1, validFrames.length - 1));
                        if (bar) bar.style.width = `${Math.min(100, Math.max(0, p * 100)).toFixed(1)}%`;

                        if (timeBadge && duration > 0) {
                            const curSec = Math.floor(p * duration);
                            timeBadge.textContent = `${formatSecondsToHHMMSS(curSec)} (${Math.round(p * 100)}%)`;
                        }
                    }

                    // Auto-cycle through frames every 1.2 seconds
                    cycleTimer = setInterval(() => {
                        if (isScrubbing) return;
                        setFrame((currentFrameIdx + 1) % validFrames.length);
                    }, 1200);

                    // Interactive horizontal scrub on mouse movement
                    previewContainer.addEventListener('mousemove', (e) => {
                        isScrubbing = true;
                        const rect = previewContainer.getBoundingClientRect();
                        const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
                        const pct = rect.width > 0 ? (x / rect.width) : 0;
                        const frameIdx = Math.min(validFrames.length - 1, Math.floor(pct * validFrames.length));
                        setFrame(frameIdx, pct);

                        if (resumeCycleTimer) clearTimeout(resumeCycleTimer);
                        resumeCycleTimer = setTimeout(() => {
                            isScrubbing = false;
                        }, 1400);
                    });
                }

                thumbElem.appendChild(previewContainer);

                // Auto-cleanup preview after 20 seconds of continuous hover
                stopTimer = setTimeout(() => {
                    cleanupPreview();
                }, 20000);
            }, 180); // 180ms hover debounce
        });

        thumbElem.addEventListener('mouseleave', () => {
            cleanupPreview();
        });
    }

    function renderChannelVideos(videos, username, append = false) {
        if (!channelVideosList) return;
        channelVideosList.classList.remove('hidden');

        if (!append) {
            currentLoadedVideos = [...videos];
            if (!videos.length) {
                const label = channelType === 'vods' ? 'VODs' : channelType;
                channelVideosList.innerHTML = `<div class="channel-videos-empty">No ${escapeHtml(label)} found for <strong>${escapeHtml(username)}</strong> on ${channelPlatform === 'kick' ? 'Kick' : 'Twitch'}.</div>`;
                if (channelLoadMoreRow) channelLoadMoreRow.classList.add('hidden');
                if (channelMediaVaultPanel) channelMediaVaultPanel.classList.remove('hidden');
                if (vaultCountBadge) vaultCountBadge.textContent = '0 items';
                return;
            }
            channelVideosList.innerHTML = '';
        } else {
            currentLoadedVideos.push(...videos);
        }

        const currentUrl = sectionUrlInput ? sectionUrlInput.value.trim() : '';
        const startIndex = append ? currentLoadedVideos.length - videos.length : 0;

        const fragment = document.createDocumentFragment();
        videos.forEach((v, idx) => {
            const globalIndex = startIndex + idx;
            const meta = [formatRelativeDate(v.date), formatViews(v.views)].filter(Boolean).join(' • ');
            const thumb = v.thumbnail
                ? `<img src="${escapeAttr(v.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`
                : '';
            const featuredBadge = (channelType === 'clips' && v.isFeatured)
                ? `<span class="channel-clip-featured-badge" title="Featured Clip"><i class="fa-solid fa-star"></i> Featured</span>`
                : '';

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `channel-video-item${v.url === currentUrl ? ' selected' : ''}`;
            btn.dataset.index = globalIndex;
            btn.title = v.title || '';
            btn.innerHTML = `
                <span class="channel-video-thumb">
                    ${thumb}
                    ${featuredBadge}
                    <span class="channel-video-duration">${formatSecondsToHHMMSS(v.duration)}</span>
                </span>
                <span class="channel-video-info">
                    <span class="channel-video-title">${escapeHtml(v.title || 'Untitled')}</span>
                    <span class="channel-video-meta">${escapeHtml(meta)}</span>
                </span>`;

            const thumbSpan = btn.querySelector('.channel-video-thumb');
            setupThumbnailHoverPreview(thumbSpan, v, channelPlatform, channelType);

            btn.addEventListener('click', () => {
                channelVideosList.querySelectorAll('.channel-video-item').forEach(b => b.classList.remove('selected'));
                btn.classList.add('selected');
                selectChannelVideo(currentLoadedVideos[globalIndex]);
            });

            fragment.appendChild(btn);
        });

        channelVideosList.appendChild(fragment);

        // Show and update Streamer Media Vault Panel below CLI Output
        if (channelMediaVaultPanel) {
            channelMediaVaultPanel.classList.remove('hidden');
            if (channelVaultTitle) {
                const platformLabel = channelPlatform === 'kick' ? 'Kick' : 'Twitch';
                let rangeLabel = '';
                if (channelType === 'clips') {
                    if (channelRange === 'featured') rangeLabel = ' - ⭐ Featured';
                    else if (channelRange === '24h') rangeLabel = ' - 24 Hours';
                    else if (channelRange === '7d') rangeLabel = ' - Week (7 Days)';
                    else if (channelRange === '30d') rangeLabel = ' - 30 Days';
                }
                const typeLabel = (channelType === 'clips' && channelRange === 'featured')
                    ? 'Featured Clips'
                    : (channelType === 'vods' ? 'VODs' : (channelType === 'highlights' ? 'Highlights' : 'Clips'));
                channelVaultTitle.textContent = `${username}'s ${typeLabel} (${platformLabel}${rangeLabel})`;
            }
            if (vaultCountBadge) {
                vaultCountBadge.textContent = `${currentLoadedVideos.length} items`;
            }
            if (!append && videos.length) {
                channelMediaVaultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        }

        // Update Load More button visibility
        if (channelLoadMoreRow && channelLoadMoreBtn) {
            if (channelHasMore) {
                channelLoadMoreRow.classList.remove('hidden');
                channelLoadMoreBtn.innerHTML = `<i class="fa-solid fa-angles-down"></i> Load More ${channelType === 'clips' ? 'Clips' : 'Videos'}`;
            } else {
                channelLoadMoreRow.classList.add('hidden');
            }
        }
    }

    function selectChannelVideo(video) {
        if (!video || !sectionUrlInput) return;
        if (activeTabId !== 'tab-section-clipper') {
            activateTab('tab-section-clipper');
        }
        const titleElem = document.getElementById('section-title');
        const startElem = document.getElementById('section-start');
        const endElem = document.getElementById('section-end');

        // Prime the title cache so the auto-fetch resolves instantly without another yt-dlp call
        if (video.title) titleFetchCache.set(video.url, video.title);
        if (titleElem && video.title) {
            titleElem.value = video.title;
            titleElem.dataset.autoFetched = 'true';
        }

        const duration = Math.floor(video.duration || 0);
        if (duration > 0) {
            knownMediaDuration = duration;
            knownMediaDurationUrl = video.url;
            clipTimelineZoom = 'full';
            clipTimelineViewStart = 0;
        }
        if (startElem && endElem) {
            if (channelType === 'clips' && duration > 0) {
                // Clips are short: default to the whole clip
                startElem.value = '00:00:00';
                endElem.value = formatSecondsToHHMMSS(duration);
            } else if (duration > 0) {
                const toSec = (t) => (t || '').split(':').reduce((acc, p) => acc * 60 + (parseInt(p, 10) || 0), 0);
                if (toSec(startElem.value) >= duration) startElem.value = '00:00:00';
                if (toSec(endElem.value) > duration) endElem.value = formatSecondsToHHMMSS(duration);
            }
        }

        sectionUrlInput.value = video.url;
        sectionUrlInput.dispatchEvent(new Event('input')); // platform detect + title + player embed
        updateSectionDurationDisplay();
        updateGeneratedCommand();
        if (typeof renderClipTimeline === 'function') renderClipTimeline();

        const kind = channelType === 'vods' ? 'VOD' : (channelType === 'highlights' ? 'Highlight' : 'Clip');
        logToConsole(`[Channel Browser] Loaded ${channelPlatform === 'kick' ? 'Kick' : 'Twitch'} ${kind}: "${video.title}" (${formatSecondsToHHMMSS(duration)})`, 'success');
    }

    async function loadChannelVideos(force = false) {
        if (!channelUsernameInput) return;
        const username = normalizeChannelInput(channelUsernameInput.value);
        if (username !== channelUsernameInput.value.trim()) channelUsernameInput.value = username;

        if (!username || username.length < 2) {
            setChannelStatus('');
            if (channelVideosList) { channelVideosList.innerHTML = ''; channelVideosList.classList.add('hidden'); }
            if (channelLoadMoreRow) channelLoadMoreRow.classList.add('hidden');
            if (channelMediaVaultPanel) channelMediaVaultPanel.classList.add('hidden');
            lastChannelQueryKey = '';
            currentLoadedVideos = [];
            channelHasMore = false;
            return;
        }
        if (!/^[A-Za-z0-9_-]{2,30}$/.test(username)) {
            setChannelStatus('Usernames can only contain letters, numbers, _ and -', 'error');
            return;
        }

        const queryKey = `${channelPlatform}:${username.toLowerCase()}:${channelType}:${channelRange}`;
        if (!force && queryKey === lastChannelQueryKey) return;
        lastChannelQueryKey = queryKey;

        channelPage = 1;
        channelCursor = null;
        channelHasMore = false;

        const seq = ++channelRequestSeq;
        const platformLabel = channelPlatform === 'kick' ? 'Kick' : 'Twitch';
        let rangeText = '';
        if (channelType === 'clips') {
            if (channelRange === 'featured') rangeText = ' (Featured)';
            else if (channelRange === '24h') rangeText = ' (24 Hours)';
            else if (channelRange === '7d') rangeText = ' (Week)';
            else if (channelRange === '30d') rangeText = ' (30 Days)';
        }
        setChannelStatus(`⚡ Loading ${username}'s ${channelType}${rangeText} from ${platformLabel}...`, 'loading');
        if (channelSearchBtn) channelSearchBtn.classList.add('fetching');

        try {
            const params = new URLSearchParams({
                platform: channelPlatform,
                username,
                type: channelType,
                range: channelRange,
                page: '1'
            });
            const res = await fetch(`/api/channel-videos?${params.toString()}`);
            const data = await res.json();
            if (seq !== channelRequestSeq) return; // a newer search superseded this one

            if (!data.success) {
                lastChannelQueryKey = ''; // allow retry
                setChannelStatus(data.error || 'Could not load channel', 'error');
                if (channelVideosList) {
                    channelVideosList.classList.remove('hidden');
                    channelVideosList.innerHTML = `<div class="channel-videos-empty">${escapeHtml(data.error || 'Could not load channel videos.')}</div>`;
                }
                if (channelLoadMoreRow) channelLoadMoreRow.classList.add('hidden');
                return;
            }

            const videos = Array.isArray(data.videos) ? data.videos : [];
            channelHasMore = !!data.hasMore;
            channelCursor = data.nextCursor || null;
            channelPage = data.page || 1;

            const typeLabel = channelType === 'vods' ? 'VODs' : (channelType === 'highlights' ? 'Highlights' : 'Clips');
            setChannelStatus(videos.length ? `✓ ${videos.length} ${typeLabel} loaded in vault below` : `No ${typeLabel} found`, videos.length ? 'success' : '');
            renderChannelVideos(videos, username, false);
        } catch (err) {
            if (seq !== channelRequestSeq) return;
            lastChannelQueryKey = '';
            setChannelStatus('Backend server unreachable', 'error');
        } finally {
            if (seq === channelRequestSeq && channelSearchBtn) channelSearchBtn.classList.remove('fetching');
        }
    }

    async function loadMoreChannelVideos() {
        if (isLoadingMore || !channelHasMore || !channelUsernameInput) return;
        const username = normalizeChannelInput(channelUsernameInput.value);
        if (!username) return;

        isLoadingMore = true;
        if (channelLoadMoreBtn) {
            channelLoadMoreBtn.disabled = true;
            channelLoadMoreBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Loading more...`;
        }
        setChannelStatus(`⚡ Loading more ${channelType}...`, 'loading');

        try {
            const nextPage = channelPage + 1;
            const params = new URLSearchParams({
                platform: channelPlatform,
                username,
                type: channelType,
                range: channelRange,
                page: String(nextPage)
            });
            if (channelCursor) {
                params.set('cursor', channelCursor);
            }

            const res = await fetch(`/api/channel-videos?${params.toString()}`);
            const data = await res.json();

            if (!data.success || !Array.isArray(data.videos) || data.videos.length === 0) {
                channelHasMore = false;
                if (channelLoadMoreRow) channelLoadMoreRow.classList.add('hidden');
                setChannelStatus(`✓ All ${currentLoadedVideos.length} loaded`, 'success');
                return;
            }

            channelPage = data.page || nextPage;
            channelHasMore = !!data.hasMore;
            channelCursor = data.nextCursor || null;

            renderChannelVideos(data.videos, username, true);
            setChannelStatus(`✓ ${currentLoadedVideos.length} loaded — click one to load`, 'success');
            logToConsole(`[Channel Browser] Loaded +${data.videos.length} more ${channelType} (${currentLoadedVideos.length} total)`, 'info');
        } catch (e) {
            console.error('Error loading more videos:', e);
            setChannelStatus('Failed to load more items', 'error');
        } finally {
            isLoadingMore = false;
            if (channelLoadMoreBtn) {
                channelLoadMoreBtn.disabled = false;
                channelLoadMoreBtn.innerHTML = `<i class="fa-solid fa-angles-down"></i> Load More ${channelType === 'clips' ? 'Clips' : 'Videos'}`;
            }
        }
    }

    if (channelUsernameInput) {
        channelUsernameInput.addEventListener('input', () => {
            clearTimeout(channelDebounceTimer);
            channelDebounceTimer = setTimeout(() => loadChannelVideos(false), 400);
        });
        channelUsernameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                clearTimeout(channelDebounceTimer);
                loadChannelVideos(true);
            }
        });
    }
    if (channelSearchBtn) {
        channelSearchBtn.addEventListener('click', () => {
            clearTimeout(channelDebounceTimer);
            loadChannelVideos(true);
        });
    }
    if (channelPlatformToggle) {
        channelPlatformToggle.querySelectorAll('.channel-toggle-btn').forEach(btn => {
            btn.addEventListener('click', () => selectChannelPlatform(btn.getAttribute('data-platform')));
        });
    }
    if (channelTypeToggle) {
        channelTypeToggle.querySelectorAll('.channel-toggle-btn').forEach(btn => {
            btn.addEventListener('click', () => selectChannelType(btn.getAttribute('data-type')));
        });
    }
    if (channelRangeToggle) {
        channelRangeToggle.querySelectorAll('.channel-range-btn').forEach(btn => {
            btn.addEventListener('click', () => selectChannelRange(btn.getAttribute('data-range')));
        });
    }
    if (channelLoadMoreBtn) {
        channelLoadMoreBtn.addEventListener('click', () => {
            loadMoreChannelVideos();
        });
    }

    // --- Clipboard Paste Helper ---
    window.pasteClipboard = async function(inputId) {
        try {
            const text = await navigator.clipboard.readText();
            const inputElem = document.getElementById(inputId);
            if (inputElem) {
                inputElem.value = text;
                inputElem.dispatchEvent(new Event('input')); // triggers auto-fetch debounce once
                logToConsole(`[Input] Pasted clipboard content into input: "${text.substring(0, 35)}..."`, 'info');
                updateGeneratedCommand();
            }
        } catch (err) {
            logToConsole('[Warning] Clipboard access permissions required to paste automatically.', 'system');
        }
    };

    // --- Silence dB Preset Helper ---
    window.setDbValue = function(val) {
        const slider = document.getElementById('silence-db');
        const badge = document.getElementById('silence-db-val');
        if (slider && badge) {
            slider.value = val;
            badge.textContent = val + ' dB';
            
            // Highlight active guide
            document.querySelectorAll('.db-guide-grid span').forEach(sp => sp.classList.remove('active-guide'));
            event.target.classList.add('active-guide');
            updateGeneratedCommand();
        }
    };

    // --- Analysis Radio Mode ---
    window.selectAnalysisMode = function(mode) {
        document.querySelectorAll('.radio-card').forEach(rc => rc.classList.remove('active'));
        const activeRadio = document.querySelector(`input[name="analysis-mode"][value="${mode}"]`);
        if (activeRadio) {
            activeRadio.checked = true;
            activeRadio.closest('.radio-card').classList.add('active');
            updateActionBtnForTab();
            updateGeneratedCommand();
        }
        const tagsSummary = document.getElementById('tags-mode-summary');
        if (tagsSummary) {
            tagsSummary.style.display = mode === 'tags' ? 'flex' : 'none';
        }
        const rangeRow = document.getElementById('transcript-range-row');
        if (rangeRow) {
            rangeRow.style.display = mode === 'transcript' ? 'flex' : 'none';
        }
        if (mode === 'transcript') {
            updateTranscriptPlatformUI();
        }
        if (typeof renderClipTimeline === 'function') {
            renderClipTimeline();
        }
    };

    // --- CLI Command Generator ---
    function buildCommandForActiveTab() {
        let cmd = '';

        switch (activeTabId) {
            case 'tab-quick-download': {
                const url = document.getElementById('quick-url').value.trim() || '<VIDEO_URL>';
                const titleVal = document.getElementById('quick-title')?.value.trim();
                const cleanTitle = titleVal ? sanitizeFilename(titleVal) : '';
                const fmt = document.getElementById('quick-format').value;
                const impersonate = url.toLowerCase().includes('kick.com') ? ' --impersonate Chrome' : '';

                if (fmt === 'audio_mp3' || fmt === 'audio_m4a' || fmt === 'bestaudio/best') {
                    const audioFmt = fmt === 'audio_m4a' ? 'm4a' : 'mp3';
                    const audioSel = audioFmt === 'm4a' ? 'bestaudio[ext=m4a]/bestaudio/best' : 'bestaudio/best';
                    const out = `downloads/${cleanTitle || '%(title)s'}.%(ext)s`;
                    cmd = `yt-dlp${impersonate} --js-runtimes node --newline --no-part -f "${audioSel}" -x --audio-format ${audioFmt} --audio-quality 0 -o "${out}" "${url}"`;
                } else {
                    const realFmt = fmt === 'compat_mp4'
                        ? 'bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo+bestaudio/best'
                        : fmt;
                    const sortFlag = fmt === 'compat_mp4' ? ' -S "vcodec:h264,acodec:m4a"' : '';
                    const out = cleanTitle
                        ? `downloads/${cleanTitle}.%(ext)s`
                        : `downloads/%(title)s_%(height|best)sp.%(ext)s`;
                    cmd = `yt-dlp${impersonate} --js-runtimes node --newline --no-part -f "${realFmt}"${sortFlag} --merge-output-format mp4 -o "${out}" "${url}"`;
                }
                break;
            }

            case 'tab-section-clipper': {
                const url = document.getElementById('section-url').value.trim() || '<VIDEO_URL>';
                const titleVal = document.getElementById('section-title')?.value.trim();
                const cleanTitle = titleVal ? sanitizeFilename(titleVal) : '';
                const start = document.getElementById('section-start').value.trim() || '00:00:00';
                const end = document.getElementById('section-end').value.trim() || '00:01:00';
                const rangeTag = `${start.replace(/[:.]/g, '-')}_to_${end.replace(/[:.]/g, '-')}`;
                const preset = document.getElementById('section-format-preset')?.value || 'auto';
                const cutMode = document.getElementById('section-cut-mode')?.value || 'fast';
                const cropMode = document.getElementById('section-crop-mode')?.value || 'original';
                const impersonate = url.toLowerCase().includes('kick.com') ? ' --impersonate Chrome' : '';

                if (preset === 'mp3') {
                    const baseName = cleanTitle ? `${cleanTitle}_${rangeTag}` : `%(title)s_${rangeTag}`;
                    const out = `downloads/${baseName}.%(ext)s`;
                    cmd = `yt-dlp --js-runtimes node${impersonate} --newline --no-part --download-sections "*${start}-${end}" -f "bestaudio/best" -x --audio-format mp3 --audio-quality 0 -o "${out}" "${url}"`;
                } else {
                    const formatMap = {
                        auto: 'bestvideo+bestaudio/best',
                        compat: 'bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo+bestaudio/best',
                        '1080p': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
                        '720p': 'bestvideo[height<=720]+bestaudio/best[height<=720]/best',
                        '480p': 'bestvideo[height<=480]+bestaudio/best[height<=480]/best',
                        '1080p60': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
                        best: 'bestvideo+bestaudio/best'
                    };
                    const fmtStr = formatMap[preset] || formatMap.auto;
                    // For Exact Frame Cut (re-encode), preferring H.264/AAC avoids 10x-20x slower VP9/AV1 software re-encoding
                    const preferH264 = preset === 'compat' || cutMode === 'exact';
                    const sortFlag = preferH264 ? ' -S "vcodec:h264,acodec:m4a"' : '';
                    const exactFlag = cutMode === 'exact' ? ' --force-keyframes-at-cuts' : '';
                    const ppArgs = cutMode === 'exact'
                        ? ' --postprocessor-args "Merger+ffmpeg:-movflags +faststart"'
                        : ' --downloader-args "ffmpeg_i:-fflags +discardcorrupt+igndts" --postprocessor-args "Merger+ffmpeg:-c copy -avoid_negative_ts make_zero -movflags +faststart"';
                    const cropSuffix = (cropMode === 'vertical_crop' || cropMode === 'vertical_blur') ? '_9x16' : '';
                    const baseName = cleanTitle ? `${cleanTitle}_${rangeTag}${cropSuffix}` : `%(title)s_${rangeTag}${cropSuffix}`;
                    const out = `downloads/${baseName}.%(ext)s`;
                    cmd = `yt-dlp --js-runtimes node${impersonate} --newline --no-part --download-sections "*${start}-${end}"${exactFlag} -f "${fmtStr}"${sortFlag} --merge-output-format mp4${ppArgs} -o "${out}" "${url}"`;
                }
                break;
            }

            case 'tab-multi-section': {
                const url = document.getElementById('multi-url').value.trim() || '<VIDEO_URL>';
                const outDir = document.getElementById('multi-output').value.trim() || 'downloads/yt-sections';
                const preset = document.getElementById('multi-format-preset')?.value || 'auto';
                const cutMode = document.getElementById('multi-cut-mode')?.value || 'fast';
                const formatMap = {
                    auto: 'bestvideo+bestaudio/best',
                    compat: 'bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo+bestaudio/best',
                    '1080p': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
                    '720p': 'bestvideo[height<=720]+bestaudio/best[height<=720]/best',
                    '480p': 'bestvideo[height<=480]+bestaudio/best[height<=480]/best'
                };
                const fmtStr = formatMap[preset] || formatMap.auto;
                const sortFlag = (preset === 'compat' || cutMode === 'exact') ? ' -S "vcodec:h264,acodec:m4a"' : '';
                const exactFlag = cutMode === 'exact' ? ' --force-keyframes-at-cuts' : '';
                const ppArgs = cutMode === 'exact'
                    ? ' --postprocessor-args "Merger+ffmpeg:-movflags +faststart"'
                    : ' --downloader-args "ffmpeg_i:-fflags +discardcorrupt+igndts" --postprocessor-args "Merger+ffmpeg:-c copy -avoid_negative_ts make_zero -movflags +faststart"';
                const items = Array.from(rangesListUl.querySelectorAll('.range-item')).map(li => {
                    return li.dataset.range || li.querySelector('span')?.textContent.replace(/^[\s\S]*?(\d{2}:\d{2}:\d{2}-\d{2}:\d{2}:\d{2})/, '$1').trim();
                }).filter(Boolean);
                
                const impersonate = url.toLowerCase().includes('kick.com') ? ' --impersonate Chrome' : '';
                if (items.length === 0) {
                    cmd = `yt-dlp${impersonate} --js-runtimes node --newline --no-part "${url}" --download-sections "*00:01:00-00:02:30"${exactFlag} -f "${fmtStr}"${sortFlag} --merge-output-format mp4${ppArgs} -o "${outDir}/clip_00-01-00-00-02-30.%(ext)s"`;
                } else {
                    const rangesCmds = items.map(r => `yt-dlp${impersonate} --js-runtimes node --newline --no-part "${url}" --download-sections "*${r}"${exactFlag} -f "${fmtStr}"${sortFlag} --merge-output-format mp4${ppArgs} -o "${outDir}/clip_${r.replace(/:/g, '-')}.%(ext)s"`).join(' && ');
                    cmd = `if not exist "${outDir}" mkdir "${outDir}" && ${rangesCmds}`;
                }
                break;
            }

            case 'tab-shorts-harvest': {
                let channel = document.getElementById('shorts-channel').value.trim() || '@channelname';
                if (channel.startsWith('@')) {
                    channel = `https://www.youtube.com/${channel}`;
                }
                if (/youtube\.com\/@[^/]+$/i.test(channel)) {
                    channel = `${channel}/shorts`;
                }
                const maxDur = document.getElementById('shorts-duration')?.value || '61';
                const maxCount = document.getElementById('shorts-max-count')?.value || '25';
                const outDir = document.getElementById('shorts-output')?.value || 'downloads/shorts';
                const useArchive = document.getElementById('shorts-archive-check')?.checked;
                
                const archiveFlag = useArchive ? ` --download-archive "${outDir}/downloaded.txt"` : '';
                const limitFlag = maxCount !== 'all' ? ` --playlist-end ${maxCount}` : '';
                cmd = `yt-dlp --js-runtimes node --sleep-requests 1.5 --extractor-args "youtube:player_client=android_vr,web_creator" --newline "${channel}" --match-filter "duration < ${maxDur}"${limitFlag} -f "bestvideo+bestaudio/best" --merge-output-format mp4 -o "${outDir}/%(title)s - %(id)s.%(ext)s"${archiveFlag}`;
                break;
            }

            case 'tab-silence-cutter': {
                const url = document.getElementById('silence-url').value.trim() || '<VIDEO_URL>';
                const db = document.getElementById('silence-db')?.value || '-33';
                const margin = document.getElementById('silence-margin')?.value || '50';
                const titleVal = document.getElementById('silence-title')?.value.trim();
                const filename = titleVal ? sanitizeFilename(titleVal) : 'silence_clip';
                const rawPath = `downloads/${filename}_raw.mp4`;
                const cutPath = `downloads/${filename}_cut.mp4`;
                cmd = `yt-dlp --js-runtimes node --newline -f "bestvideo+bestaudio/best" --merge-output-format mp4 -o "${rawPath}" "${url}" && auto-editor "${rawPath}" --edit audio:${db}dB --margin ${margin} --output "${cutPath}"`;
                break;
            }

            case 'tab-file-converter': {
                const input = document.getElementById('convert-input').value.trim() || 'input_media.mkv';
                const outName = document.getElementById('convert-name').value.trim() || 'converted_clip';
                const preset = document.getElementById('convert-preset')?.value || 'copy';
                let ffmpegFlags = '-c copy -movflags +faststart';
                let outExt = 'mp4';
                if (preset === 'h264') {
                    ffmpegFlags = '-c:v libx264 -preset fast -crf 20 -c:a aac -b:a 192k -movflags +faststart';
                } else if (preset === 'audio') {
                    ffmpegFlags = '-vn -c:a libmp3lame -q:a 2';
                    outExt = 'mp3';
                }
                cmd = `ffmpeg -y -i "${input}" ${ffmpegFlags} "downloads/${outName}.${outExt}"`;
                break;
            }

            case 'tab-yt-tags': {
                const url = document.getElementById('tags-url').value.trim() || '<VIDEO_URL>';
                const mode = document.querySelector('input[name="analysis-mode"]:checked')?.value || 'tags';

                if (mode === 'tags') {
                    cmd = `yt-dlp -j "${url}" | jq -r ".tags // [\\"No tags\\"] | join(\\", \\")"`;
                } else {
                    const start = (document.getElementById('transcript-start')?.value || '').trim();
                    const end = (document.getElementById('transcript-end')?.value || '').trim();
                    let rangeArgs = '';
                    if (end.toLowerCase() === 'full') {
                        rangeArgs = ' --full';
                    } else {
                        if (start) rangeArgs += ` --start ${start}`;
                        if (end) rangeArgs += ` --end ${end}`;
                    }
                    cmd = `python transcribe_whisper.py "${url}"${rangeArgs}`;
                }
                break;
            }

            case 'tab-yt-thumbnail': {
                const url = document.getElementById('thumb-url').value.trim() || '<VIDEO_URL>';
                const titleVal = document.getElementById('thumb-title')?.value.trim();
                const timeVal = document.getElementById('thumb-timestamp')?.value.trim();
                const fmtExt = document.getElementById('thumb-format')?.value === 'png' ? 'png' : 'jpg';
                const outName = titleVal ? sanitizeFilename(titleVal) : '%(title)s';
                const ytId = extractYtId(url);
                if (ytId && !timeVal) {
                    cmd = `curl -L -o "downloads/${outName}.jpg" "https://img.youtube.com/vi/${ytId}/maxresdefault.jpg"`;
                } else if (timeVal) {
                    cmd = `yt-dlp --js-runtimes node -g -f "22/best[height<=720]/18/best" "${url}" | xargs -I {} ffmpeg -y -ss ${timeVal} -i "{}" -frames:v 1 "downloads/${outName}_${timeVal.replace(/:/g, '-')}.${fmtExt}"`;
                } else {
                    cmd = `yt-dlp --skip-download --write-thumbnail --convert-thumbnails ${fmtExt} -o "downloads/${outName}" "${url}"`;
                }
                break;
            }

            case 'tab-hdd-mirror': {
                const src = document.getElementById('mirror-source').value.trim() || 'downloads';
                const dest = document.getElementById('mirror-dest').value.trim() || 'D:\\ClipsBackup';
                const mode = document.getElementById('mirror-mode')?.value || 'safe';
                const flags = mode === 'mirror' ? '/MIR /R:1 /W:1 /NFL /NDL /NJH /NJS' : '/E /XO /R:1 /W:1 /NFL /NDL /NJH /NJS';
                cmd = `robocopy "${src}" "${dest}" ${flags}`;
                break;
            }

            case 'tab-emote-fetcher': {
                const url = document.getElementById('emote-url')?.value.trim() || getPreferredActiveUrl() || '<VIDEO_URL>';
                const scope = document.getElementById('emote-scan-scope')?.value || 'range';
                const start = document.getElementById('emote-start')?.value.trim() || '00:00:00';
                const end = document.getElementById('emote-end')?.value.trim() || '00:02:00';
                const cam = document.getElementById('emote-cam-region')?.value || 'full';
                const budget = document.getElementById('emote-frame-budget')?.value || '60';
                cmd = `POST /api/emote-sample-frames { url: "${url}", scope: "${scope}", range: "${start}-${end}", camRegion: "${cam}", maxFrames: ${budget} } -> Browser MediaPipe 52-Blendshapes`;
                break;
            }

            case 'tab-ai-image': {
                const prompt = (document.getElementById('ai-img-prompt')?.value.trim() || '<YOUR_PROMPT>').replace(/"/g, '\\"');
                const size = document.getElementById('ai-img-size')?.value || 'match';
                const refCount = Array.isArray(window.__aiReferences) ? window.__aiReferences.length : 0;
                if (window.__aiImageProvider === 'cloudflare') {
                    const cfModel = document.getElementById('cf-ai-model')?.value || '@cf/black-forest-labs/flux-2-klein-9b';
                    const cfAcc = document.getElementById('cf-account-id-input')?.value.trim() || '<ACCOUNT_ID>';
                    cmd = `curl -X POST "https://api.cloudflare.com/client/v4/accounts/${cfAcc}/ai/run/${cfModel}" -H "Authorization: Bearer <CF_TOKEN>" -F 'prompt=${prompt}' -F 'size=${size}' # refs=${refCount}`;
                } else {
                    const baseUrl = (document.getElementById('unsloth-url-input')?.value.trim() || 'http://127.0.0.1:8888').replace(/\/+$/, '');
                    const wf = document.getElementById('ai-img-workflow')?.value || 'auto';
                    cmd = `curl -X POST "${baseUrl}/api/inference/images/generate" -H "Authorization: Bearer <UNSLOTH_KEY>" -H "Content-Type: application/json" -d '{"prompt":"${prompt}","workflow":"${wf}","size":"${size}","reference_images":${refCount}}'`;
                }
                break;
            }
        }

        return cmd;
    }

    function updateGeneratedCommand() {
        const cmd = buildCommandForActiveTab();
        generatedCliCode.textContent = cmd;
        modalCliCode.textContent = cmd;
    }

    // Add change/input listeners across inputs
    document.querySelectorAll('input, select').forEach(elem => {
        elem.addEventListener('input', () => {
            updateActionBtnForTab();
            updateGeneratedCommand();
            checkMediaUrlInput();
        });
        elem.addEventListener('change', () => {
            updateActionBtnForTab();
            updateGeneratedCommand();
            checkMediaUrlInput();
        });
    });

    // --- Unified Media Player & Timestamp Capture ---
    const mediaPlayerCard = document.getElementById('media-player-card');
    const playerContainer = document.getElementById('player-iframe-container');
    const playerTitle = document.getElementById('media-player-title');
    const playerIcon = document.getElementById('player-type-icon');

    let activePlayerType = 'none'; // 'youtube', 'twitch', 'kick', 'html5', 'none'
    let currentEmbeddedMediaId = ''; // Track active video/VOD ID to prevent reloading iframe
    let ytPlayerInstance = null;
    let twitchPlayerInstance = null;
    let activeKickHlsInstance = null;
    let clipPreviewLoopTimer = null;
    let clipAuditionEndTimer = null;
    let lastActiveUrl = '';
    let knownMediaDuration = 0;
    let knownMediaDurationUrl = '';
    let clipTimelineZoom = 'full'; // 'full' | 'fit' | number (seconds visible)
    let clipTimelineViewStart = 0;
    let clipTimelineViewEnd = 0;
    let clipTimelineDragState = null;
    let activeTwitchHeatmap = null; // { vodId, duration, maxRate, avgRate, buckets, peaks }

    function getActiveTabUrlInputId() {
        const tabUrlMap = {
            'tab-quick-download': 'quick-url',
            'tab-section-clipper': 'section-url',
            'tab-multi-section': 'multi-url',
            'tab-emote-fetcher': 'emote-url',
            'tab-silence-cutter': 'silence-url',
            'tab-yt-tags': 'tags-url',
            'tab-yt-thumbnail': 'thumb-url'
        };
        return tabUrlMap[activeTabId] || null;
    }

    function getPreferredActiveUrl() {
        const tabInputId = getActiveTabUrlInputId();
        if (tabInputId) {
            const tabVal = document.getElementById(tabInputId)?.value.trim();
            if (tabVal && tabVal.length > 10) return tabVal;
        }
        const urlInputIds = ['section-url', 'emote-url', 'quick-url', 'multi-url', 'silence-url', 'tags-url', 'thumb-url'];
        for (const id of urlInputIds) {
            const elem = document.getElementById(id);
            if (elem && elem.value.trim().length > 10) {
                return elem.value.trim();
            }
        }
        return lastActiveUrl || '';
    }

    function cleanupDirectHtml5Player() {
        if (activeKickHlsInstance) {
            try { activeKickHlsInstance.destroy(); } catch (e) {}
            activeKickHlsInstance = null;
        }
        const vid = document.getElementById('direct-html5-player');
        if (vid) {
            try {
                vid.pause();
                vid.removeAttribute('src');
                vid.load();
            } catch (e) {}
        }
    }

    function mountDirectHtml5Video(streamUrl, fallbackIframeSrc = null) {
        if (!playerContainer) return;
        cleanupDirectHtml5Player();
        playerContainer.innerHTML = `<video id="direct-html5-player" controls playsinline style="width:100%;height:100%;display:block;background:#000;object-fit:contain;outline:none;"></video>`;
        const videoEl = document.getElementById('direct-html5-player');
        if (!videoEl) return;

        videoEl.addEventListener('seeked', () => {
            const cur = Number(videoEl.currentTime || 0);
            const liveTimeElem = document.getElementById('player-live-time-display');
            if (liveTimeElem) liveTimeElem.textContent = formatSecondsToHHMMSS(cur);
            if (cur > 0) syncStartTimeFromPlayer(cur, { isExplicitSeek: true });
            renderClipTimeline();
        });
        videoEl.addEventListener('loadedmetadata', () => {
            if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
                knownMediaDuration = Math.floor(videoEl.duration);
                knownMediaDurationUrl = lastActiveUrl;
            }
            updateSectionDurationDisplay();
            renderClipTimeline();
        });
        videoEl.addEventListener('durationchange', () => {
            if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
                knownMediaDuration = Math.floor(videoEl.duration);
                knownMediaDurationUrl = lastActiveUrl;
                renderClipTimeline();
            }
        });
        videoEl.addEventListener('timeupdate', () => {
            const cur = Number(videoEl.currentTime || 0);
            const liveTimeElem = document.getElementById('player-live-time-display');
            if (liveTimeElem) liveTimeElem.textContent = formatSecondsToHHMMSS(cur);
            updateClipTimelinePlayheadOnly(cur);
        });
        videoEl.addEventListener('progress', () => {
            updateClipTimelineBuffered();
        });

        const handlePlayFail = () => {
            if (fallbackIframeSrc && playerContainer) {
                cleanupDirectHtml5Player();
                playerContainer.innerHTML = `<iframe src="${fallbackIframeSrc}" style="border:none;width:100%;height:100%;display:block;" allowfullscreen="true"></iframe>`;
            }
        };

        if (streamUrl.includes('.m3u8') && typeof Hls !== 'undefined' && Hls.isSupported()) {
            activeKickHlsInstance = new Hls({ enableWorker: false });
            activeKickHlsInstance.loadSource(streamUrl);
            activeKickHlsInstance.attachMedia(videoEl);
            activeKickHlsInstance.on(Hls.Events.ERROR, (_evt, data) => {
                if (data && data.fatal) handlePlayFail();
            });
        } else {
            videoEl.onerror = handlePlayFail;
            videoEl.src = streamUrl;
        }
    }

    function loadYtIframeApi() {
        if (window.YT && window.YT.Player) return Promise.resolve();
        return new Promise(resolve => {
            if (document.getElementById('yt-iframe-api')) {
                const checkInterval = setInterval(() => {
                    if (window.YT && window.YT.Player) {
                        clearInterval(checkInterval);
                        resolve();
                    }
                }, 100);
                return;
            }
            const tag = document.createElement('script');
            tag.id = 'yt-iframe-api';
            tag.src = 'https://www.youtube.com/iframe_api';
            window.onYouTubeIframeAPIReady = () => resolve();
            document.head.appendChild(tag);
        });
    }

    function loadTwitchEmbedApi() {
        if (window.Twitch && window.Twitch.Player) return Promise.resolve();
        return new Promise(resolve => {
            if (document.getElementById('twitch-embed-api')) {
                const checkInterval = setInterval(() => {
                    if (window.Twitch && window.Twitch.Player) {
                        clearInterval(checkInterval);
                        resolve();
                    }
                }, 100);
                return;
            }
            const tag = document.createElement('script');
            tag.id = 'twitch-embed-api';
            tag.src = 'https://player.twitch.tv/js/embed/v1.js';
            tag.onload = () => resolve();
            document.head.appendChild(tag);
        });
    }

    window.checkMediaUrlInput = function() {
        const detectedUrl = getPreferredActiveUrl();
        if (!detectedUrl) return;
        embedVideoPlayer(detectedUrl, 'auto');
    };

    window.embedVideoPlayer = async function(url, forceMode = 'auto') {
        if (!url) return;
        lastActiveUrl = url;

        const isTwitch = url.toLowerCase().includes('twitch.tv');
        const isYouTube = url.toLowerCase().includes('youtube.com') || url.toLowerCase().includes('youtu.be');
        const isKick = url.toLowerCase().includes('kick.com');

        let targetMode = forceMode;
        if (forceMode === 'auto') {
            if (isTwitch) targetMode = 'twitch';
            else if (isYouTube) targetMode = 'youtube';
            else if (isKick) targetMode = 'kick';
            else targetMode = 'hidden';
        }

        if (targetMode === 'hidden') {
            closeMediaPlayer();
            return;
        }

        if (targetMode === 'youtube' && isYouTube) {
            const ytId = extractYtId(url);
            if (!ytId) return;

            if (activePlayerType === 'youtube' && currentEmbeddedMediaId === ytId && !mediaPlayerCard.classList.contains('hidden')) {
                return;
            }

            cleanupDirectHtml5Player();
            stopClipPreviewLoop(false);
            stopClipAuditionEnd(false);
            if (knownMediaDurationUrl !== url) {
                knownMediaDuration = 0;
                knownMediaDurationUrl = url;
            }
            clipTimelineZoom = 'full';
            clipTimelineViewStart = 0;
            currentEmbeddedMediaId = ytId;
            activePlayerType = 'youtube';

            if (mediaPlayerCard) mediaPlayerCard.classList.remove('hidden');
            syncMediaStageEmptyVisibility();
            clearTwitchChatHeatmap();
            if (playerTitle) playerTitle.textContent = `YouTube Player (ID: ${ytId})`;
            if (playerIcon) playerIcon.className = 'fa-brands fa-youtube player-icon yt';

            if (playerContainer) {
                playerContainer.innerHTML = `<div id="yt-player-target" style="width:100%;height:100%;"></div>`;
            }
            renderClipTimeline();
            await loadYtIframeApi();

            ytPlayerInstance = new YT.Player('yt-player-target', {
                height: '100%',
                width: '100%',
                videoId: ytId,
                playerVars: { autoplay: 0, enablejsapi: 1, iv_load_policy: 3, rel: 0, playsinline: 1 },
                events: {
                    onReady: () => {
                        try {
                            const d = ytPlayerInstance.getDuration();
                            if (d && d > 0) {
                                knownMediaDuration = Math.floor(d);
                                knownMediaDurationUrl = url;
                            }
                        } catch (e) {}
                        updateSectionDurationDisplay();
                        renderClipTimeline();
                        logToConsole(`[Player] YouTube Player loaded for video ID: ${ytId}`, 'info');
                    }
                }
            });
        } else if (targetMode === 'twitch' && isTwitch) {
            const currentHost = window.location.hostname || 'localhost';
            const vodMatch = url.match(/twitch\.tv\/videos\/(\d{6,})/i);
            const clipMatch = url.match(/(?:clips\.twitch\.tv\/|twitch\.tv\/[^\/]+\/clip\/)([A-Za-z0-9_-]+)/i);

            const mediaId = (vodMatch && vodMatch[1]) ? `vod_${vodMatch[1]}` : ((clipMatch && clipMatch[1]) ? `clip_${clipMatch[1]}` : '');

            if (!mediaId) return;

            if (activePlayerType === 'twitch' && currentEmbeddedMediaId === mediaId && !mediaPlayerCard.classList.contains('hidden')) {
                return;
            }

            cleanupDirectHtml5Player();
            stopClipPreviewLoop(false);
            stopClipAuditionEnd(false);
            if (knownMediaDurationUrl !== url) {
                knownMediaDuration = 0;
                knownMediaDurationUrl = url;
            }
            clipTimelineZoom = 'full';
            clipTimelineViewStart = 0;
            currentEmbeddedMediaId = mediaId;
            activePlayerType = 'twitch';

            if (mediaPlayerCard) mediaPlayerCard.classList.remove('hidden');
            syncMediaStageEmptyVisibility();
            if (playerIcon) playerIcon.className = 'fa-brands fa-twitch player-icon twitch';
            renderClipTimeline();

            if (vodMatch && vodMatch[1]) {
                const vodId = vodMatch[1];
                loadTwitchChatHeatmap(vodId);
                if (playerContainer) {
                    playerContainer.innerHTML = `<div id="twitch-player-target" style="width:100%;height:100%;"></div>`;
                }
                await loadTwitchEmbedApi();
                if (playerTitle) playerTitle.textContent = `Twitch VOD Player (ID: ${vodId})`;
                twitchPlayerInstance = new Twitch.Player('twitch-player-target', {
                    width: '100%',
                    height: '100%',
                    video: vodId,
                    autoplay: false,
                    parent: [currentHost]
                });
                if (twitchPlayerInstance && typeof twitchPlayerInstance.addEventListener === 'function' && window.Twitch?.Player?.READY) {
                    twitchPlayerInstance.addEventListener(Twitch.Player.READY, () => {
                        try {
                            const d = twitchPlayerInstance.getDuration();
                            if (d && d > 0) {
                                knownMediaDuration = Math.floor(d);
                                knownMediaDurationUrl = url;
                                updateSectionDurationDisplay();
                                renderClipTimeline();
                            }
                        } catch (e) {}
                    });
                }
            } else if (clipMatch && clipMatch[1]) {
                clearTwitchChatHeatmap();
                const clipId = clipMatch[1];
                const fallbackIframe = `https://clips.twitch.tv/embed?clip=${clipId}&parent=${currentHost}&autoplay=false`;
                if (playerTitle) playerTitle.textContent = `Twitch Clip Player (${clipId})`;
                if (clipDirectUrlCache.has(clipId)) {
                    mountDirectHtml5Video(clipDirectUrlCache.get(clipId), fallbackIframe);
                } else {
                    try {
                        const r = await fetch(`/api/clip-preview?platform=twitch&slug=${encodeURIComponent(clipId)}`);
                        const data = await r.json();
                        if (data && data.success && data.previewUrl) {
                            clipDirectUrlCache.set(clipId, data.previewUrl);
                            mountDirectHtml5Video(data.previewUrl, fallbackIframe);
                        } else if (playerContainer) {
                            playerContainer.innerHTML = `<iframe src="${fallbackIframe}" style="border:none;width:100%;height:100%;display:block;" allowfullscreen="true"></iframe>`;
                        }
                    } catch (e) {
                        if (playerContainer) {
                            playerContainer.innerHTML = `<iframe src="${fallbackIframe}" style="border:none;width:100%;height:100%;display:block;" allowfullscreen="true"></iframe>`;
                        }
                    }
                }
            }
        } else if ((targetMode === 'kick' || targetMode === 'auto') && isKick) {
            const clipMatch = url.match(/(?:kick\.com\/[^\/]+\/clips\/|kick\.com\/clips\/|[?&]clip=)([A-Za-z0-9_-]+)/i);
            const vodMatch = url.match(/kick\.com\/[^\/]+\/videos?\/([A-Za-z0-9_-]+)|kick\.com\/videos?\/([A-Za-z0-9_-]+)|[?&]video=([A-Za-z0-9_-]+)/i);
            const channelMatch = url.match(/kick\.com\/([A-Za-z0-9_.-]+)/i);

            let channelSlug = '';
            if (channelMatch && !['video', 'videos', 'clips', 'categories'].includes(channelMatch[1].toLowerCase())) {
                channelSlug = channelMatch[1];
            }

            const kickVodId = vodMatch ? (vodMatch[1] || vodMatch[2] || vodMatch[3]) : '';
            const kickClipId = clipMatch ? clipMatch[1] : '';
            const mediaId = kickVodId ? `kick_vod_${kickVodId}` : (kickClipId ? `kick_clip_${kickClipId}` : (channelSlug ? `kick_live_${channelSlug}` : 'kick_media'));

            if (activePlayerType === 'kick' && currentEmbeddedMediaId === mediaId && !mediaPlayerCard.classList.contains('hidden')) {
                return;
            }

            cleanupDirectHtml5Player();
            stopClipPreviewLoop(false);
            stopClipAuditionEnd(false);
            if (knownMediaDurationUrl !== url) {
                knownMediaDuration = 0;
                knownMediaDurationUrl = url;
            }
            clipTimelineZoom = 'full';
            clipTimelineViewStart = 0;
            currentEmbeddedMediaId = mediaId;
            activePlayerType = 'kick';

            if (mediaPlayerCard) mediaPlayerCard.classList.remove('hidden');
            syncMediaStageEmptyVisibility();
            clearTwitchChatHeatmap();
            if (playerIcon) playerIcon.className = 'fa-solid fa-bolt player-icon kick';
            renderClipTimeline();

            if (kickVodId || kickClipId) {
                if (playerTitle) playerTitle.textContent = kickVodId ? `Kick VOD Player (${channelSlug ? '@' + channelSlug : kickVodId.slice(0, 8) + '...'})` : `Kick Clip Player (${kickClipId})`;
                if (playerContainer) {
                    playerContainer.innerHTML = `<div style="width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:#0a0b12;color:#94a3b8;font-size:13px;"><i class="fa-solid fa-spinner fa-spin" style="font-size:22px;color:#53fc18;"></i><span>Loading Kick ${kickVodId ? 'VOD' : 'Clip'} stream...</span></div>`;
                }
                const apiUrl = kickVodId
                    ? `/api/clip-preview?platform=kick&vodId=${encodeURIComponent(kickVodId)}&url=${encodeURIComponent(url)}${channelSlug ? `&channel=${encodeURIComponent(channelSlug)}` : ''}`
                    : `/api/clip-preview?platform=kick&slug=${encodeURIComponent(kickClipId)}&url=${encodeURIComponent(url)}`;
                try {
                    const r = await fetch(apiUrl);
                    const data = await r.json();
                    if (data && data.success && data.previewUrl) {
                        if (data.duration && Number(data.duration) > 0) {
                            knownMediaDuration = Math.floor(Number(data.duration));
                            knownMediaDurationUrl = url;
                        }
                        if (playerTitle && data.title) {
                            playerTitle.textContent = `Kick ${kickVodId ? 'VOD' : 'Clip'} · ${data.title.slice(0, 48)}${data.title.length > 48 ? '…' : ''}`;
                        }
                        mountDirectHtml5Video(data.previewUrl);
                        renderClipTimeline();
                        logToConsole(`[Player] Kick ${kickVodId ? 'VOD' : 'Clip'} loaded with live timestamp controls!`, 'info');
                        return;
                    }
                } catch (e) {}

                // Never load player.kick.com/<vodId> (Kick rejects VOD UUIDs with "This embed seems to be misconfigured")
                if (playerContainer) {
                    playerContainer.innerHTML = `<div style="width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:20px;text-align:center;background:#0a0b12;border:1px solid rgba(83,252,24,0.2);color:#cbd5e1;"><i class="fa-solid fa-bolt" style="font-size:26px;color:#53fc18;"></i><div style="font-weight:600;">Kick ${kickVodId ? 'VOD' : 'Clip'} preview stream unavailable</div><div style="font-size:12px;color:#94a3b8;max-width:380px;">Kick did not return a playable preview stream for this link (it may be expired, sub-only, or still processing). You can still run Download or AI Transcript directly.</div><a href="${escapeHtml(url)}" target="_blank" rel="noopener" class="btn btn-secondary btn-sm" style="margin-top:4px;text-decoration:none;"><i class="fa-solid fa-arrow-up-right-from-square"></i> Open on Kick</a></div>`;
                }
                logToConsole(`[Player] Kick ${kickVodId ? 'VOD' : 'Clip'} preview stream unavailable for: ${url}`, 'system');
                return;
            }

            if (playerTitle) {
                playerTitle.textContent = channelSlug ? `Kick Live Player (@${channelSlug})` : 'Kick Media Player';
            }

            if (playerContainer && channelSlug) {
                playerContainer.innerHTML = `<iframe src="https://player.kick.com/${encodeURIComponent(channelSlug)}?autoplay=false&muted=false" style="border:none;width:100%;height:100%;display:block;" allowfullscreen="true"></iframe>`;
            }
            logToConsole(`[Player] Kick player loaded for: ${url}`, 'info');
        }
    };

    window.closeMediaPlayer = function() {
        cleanupDirectHtml5Player();
        stopClipPreviewLoop(false);
        stopClipAuditionEnd(false);
        if (mediaPlayerCard) mediaPlayerCard.classList.add('hidden');
        syncMediaStageEmptyVisibility();
        clearTwitchChatHeatmap();
        if (playerContainer) playerContainer.innerHTML = '';
        activePlayerType = 'none';
        currentEmbeddedMediaId = '';
        knownMediaDuration = 0;
        knownMediaDurationUrl = '';
        ytPlayerInstance = null;
        twitchPlayerInstance = null;
    };

    window.togglePlayerExpand = function() {
        const container = document.getElementById('player-iframe-container');
        const expandIcon = document.getElementById('player-expand-icon');
        if (!container) return;

        if (container.style.display === 'none') {
            container.style.display = 'block';
            if (expandIcon) expandIcon.className = 'fa-solid fa-chevron-down';
            logToConsole('[Player] Video player expanded.', 'system');
        } else {
            container.style.display = 'none';
            if (expandIcon) expandIcon.className = 'fa-solid fa-chevron-right';
            logToConsole('[Player] Video player collapsed.', 'system');
        }
    };

    // --- Collapsible Studio Console Drawer Handler ---
    window.toggleCliCollapse = function(forceExpand = null) {
        const drawer = document.getElementById('studio-console-drawer');
        const consoleBody = document.getElementById('console-output');
        const cliBox = document.querySelector('.cli-command-box');
        const collapseIcon = document.getElementById('cli-collapse-icon');
        const errBadge = document.getElementById('console-error-badge');

        if (!consoleBody) return;
        const currentlyCollapsed = consoleBody.style.display === 'none';
        const shouldExpand = forceExpand !== null ? Boolean(forceExpand) : currentlyCollapsed;

        if (shouldExpand) {
            consoleBody.style.display = 'block';
            if (cliBox) cliBox.style.display = 'block';
            if (drawer) drawer.classList.remove('console-collapsed');
            if (collapseIcon) collapseIcon.className = 'fa-solid fa-chevron-down';
            unreadConsoleErrors = 0;
            if (errBadge) errBadge.classList.add('hidden');
            consoleBody.scrollTop = consoleBody.scrollHeight;
        } else {
            consoleBody.style.display = 'none';
            if (cliBox) cliBox.style.display = 'none';
            if (drawer) drawer.classList.add('console-collapsed');
            if (collapseIcon) collapseIcon.className = 'fa-solid fa-chevron-right';
        }
    };

    function formatSecondsToHHMMSS(seconds) {
        const total = Math.max(0, Math.floor(seconds || 0));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
    }

    function getPlayerCurrentTime() {
        const html5Video = document.getElementById('direct-html5-player') || document.querySelector('#player-iframe-container video');
        if (html5Video && !isNaN(html5Video.currentTime)) {
            return html5Video.currentTime || 0;
        }
        if (activePlayerType === 'youtube' && ytPlayerInstance && typeof ytPlayerInstance.getCurrentTime === 'function') {
            try { return ytPlayerInstance.getCurrentTime() || 0; } catch (e) { return 0; }
        }
        if (activePlayerType === 'twitch' && twitchPlayerInstance && typeof twitchPlayerInstance.getCurrentTime === 'function') {
            try { return twitchPlayerInstance.getCurrentTime() || 0; } catch (e) { return 0; }
        }
        return 0;
    }

    function getPlayerDuration() {
        const html5Video = document.getElementById('direct-html5-player') || document.querySelector('#player-iframe-container video');
        if (html5Video && Number.isFinite(html5Video.duration) && html5Video.duration > 0) {
            return html5Video.duration;
        }
        if (activePlayerType === 'youtube' && ytPlayerInstance && typeof ytPlayerInstance.getDuration === 'function') {
            try {
                const d = ytPlayerInstance.getDuration();
                if (Number.isFinite(d) && d > 0) return d;
            } catch (e) {}
        }
        if (activePlayerType === 'twitch' && twitchPlayerInstance && typeof twitchPlayerInstance.getDuration === 'function') {
            try {
                const d = twitchPlayerInstance.getDuration();
                if (Number.isFinite(d) && d > 0) return d;
            } catch (e) {}
        }
        return knownMediaDuration > 0 ? knownMediaDuration : 0;
    }

    function seekPlayerTo(seconds, autoPlay = false) {
        const target = Math.max(0, Number(seconds) || 0);
        const html5Video = document.getElementById('direct-html5-player') || document.querySelector('#player-iframe-container video');
        if (html5Video) {
            try {
                html5Video.currentTime = target;
                if (autoPlay) html5Video.play().catch(() => {});
                return true;
            } catch (e) {}
        }
        if (activePlayerType === 'youtube' && ytPlayerInstance && typeof ytPlayerInstance.seekTo === 'function') {
            try {
                ytPlayerInstance.seekTo(target, true);
                if (autoPlay && typeof ytPlayerInstance.playVideo === 'function') ytPlayerInstance.playVideo();
                return true;
            } catch (e) {}
        }
        if (activePlayerType === 'twitch' && twitchPlayerInstance && typeof twitchPlayerInstance.seek === 'function') {
            try {
                twitchPlayerInstance.seek(target);
                if (autoPlay && typeof twitchPlayerInstance.play === 'function') twitchPlayerInstance.play();
                return true;
            } catch (e) {}
        }
        return false;
    }

    function seekAndPlayPlayer(seconds) {
        return seekPlayerTo(seconds, true);
    }

    function toggleActivePlayerPlayPause() {
        const html5Video = document.getElementById('direct-html5-player') || document.querySelector('#player-iframe-container video');
        if (html5Video) {
            try {
                if (html5Video.paused) html5Video.play().catch(() => {});
                else html5Video.pause();
                return true;
            } catch (e) {}
        }
        if (activePlayerType === 'youtube' && ytPlayerInstance && typeof ytPlayerInstance.getPlayerState === 'function') {
            try {
                const st = ytPlayerInstance.getPlayerState();
                if (st === 1) ytPlayerInstance.pauseVideo();
                else ytPlayerInstance.playVideo();
                return true;
            } catch (e) {}
        }
        if (activePlayerType === 'twitch' && twitchPlayerInstance && typeof twitchPlayerInstance.isPaused === 'function') {
            try {
                if (twitchPlayerInstance.isPaused()) twitchPlayerInstance.play();
                else twitchPlayerInstance.pause();
                return true;
            } catch (e) {}
        }
        return false;
    }

    function pauseActivePlayer() {
        const html5Video = document.getElementById('direct-html5-player') || document.querySelector('#player-iframe-container video');
        if (html5Video) {
            try { html5Video.pause(); } catch (e) {}
        }
        if (activePlayerType === 'youtube' && ytPlayerInstance && typeof ytPlayerInstance.pauseVideo === 'function') {
            try { ytPlayerInstance.pauseVideo(); } catch (e) {}
        }
        if (activePlayerType === 'twitch' && twitchPlayerInstance && typeof twitchPlayerInstance.pause === 'function') {
            try { twitchPlayerInstance.pause(); } catch (e) {}
        }
    }

    window.nudgeSectionTime = function(targetType = 'start', deltaSec = 1) {
        const targetId = targetType === 'start' ? 'section-start' : 'section-end';
        const elem = document.getElementById(targetId);
        if (!elem) return;
        const curSec = parseTimestampToSeconds(elem.value);
        const totalDur = getPlayerDuration();
        let nextSec = Math.max(0, Math.round(curSec + deltaSec));
        if (totalDur > 0) nextSec = Math.min(Math.floor(totalDur), nextSec);
        manualStartEditActive = true;
        if (playerBrowseSyncMode !== 'off') setPlayerBrowseSyncMode('off', { silent: true });
        elem.value = formatSecondsToHHMMSS(nextSec);
        elem.dispatchEvent(new Event('input'));
        updateSectionDurationDisplay();
        updateGeneratedCommand();
        // Visually seek the player so user sees the exact nudged frame
        if (activePlayerType !== 'none' && mediaPlayerCard && !mediaPlayerCard.classList.contains('hidden')) {
            seekPlayerTo(nextSec, false);
        }
    };

    window.nudgeTranscriptTime = function(targetType = 'start', deltaSec = 1) {
        const targetId = targetType === 'start' ? 'transcript-start' : 'transcript-end';
        const elem = document.getElementById(targetId);
        if (!elem) return;
        let curSec = parseTimestampToSeconds(elem.value);
        if (targetType === 'end' && (!elem.value.trim() || elem.value.trim().toLowerCase() === 'full')) {
            curSec = parseTimestampToSeconds(document.getElementById('transcript-start')?.value) + 60;
        }
        const nextSec = Math.max(0, Math.round(curSec + deltaSec));
        manualStartEditActive = true;
        if (playerBrowseSyncMode !== 'off') setPlayerBrowseSyncMode('off', { silent: true });
        elem.value = formatSecondsToHHMMSS(nextSec);
        elem.dispatchEvent(new Event('input'));
        updateTranscriptDurationDisplay();
        updateGeneratedCommand();
        if (activePlayerType !== 'none' && mediaPlayerCard && !mediaPlayerCard.classList.contains('hidden')) {
            seekPlayerTo(nextSec, false);
        }
    };

    window.applySectionDurationPreset = function(durationSec) {
        const startEl = document.getElementById('section-start');
        const endEl = document.getElementById('section-end');
        if (!startEl || !endEl) return;
        const startSec = Math.max(0, Math.floor(parseTimestampToSeconds(startEl.value)));
        const totalDur = getPlayerDuration();
        let targetEnd = startSec + Math.max(1, Number(durationSec) || 60);
        if (totalDur > 0 && targetEnd > Math.floor(totalDur)) {
            targetEnd = Math.floor(totalDur);
        }
        manualStartEditActive = true;
        if (playerBrowseSyncMode !== 'off') setPlayerBrowseSyncMode('off', { silent: true });
        endEl.value = formatSecondsToHHMMSS(targetEnd);
        endEl.dispatchEvent(new Event('input'));
        updateSectionDurationDisplay();
        updateGeneratedCommand();
        logToConsole(`[Clip Length] Set range to ${formatSecondsToHHMMSS(startSec)} → ${formatSecondsToHHMMSS(targetEnd)} (${formatDurationHuman(targetEnd - startSec)})`, 'info');
    };

    function stopClipAuditionEnd(pausePlayer = false) {
        if (clipAuditionEndTimer) {
            clearInterval(clipAuditionEndTimer);
            clipAuditionEndTimer = null;
        }
        if (pausePlayer) pauseActivePlayer();
        const btn = document.getElementById('btn-audition-end');
        if (btn) btn.classList.remove('btn-preview-active');
    }

    function stopClipPreviewLoop(pausePlayer = true) {
        if (clipPreviewLoopTimer) {
            clearInterval(clipPreviewLoopTimer);
            clipPreviewLoopTimer = null;
        }
        stopClipAuditionEnd(false);
        if (pausePlayer) pauseActivePlayer();
        ['btn-preview-clip-loop', 'btn-preview-transcript-loop'].forEach(btnId => {
            const btn = document.getElementById(btnId);
            if (btn) {
                btn.classList.remove('btn-preview-active');
                btn.innerHTML = `<i class="fa-solid fa-repeat" style="color: #06b6d4;"></i> Preview`;
            }
        });
    }

    function getActiveTimelineRangeRefs() {
        const isTranscriptActive = activeTabId === 'tab-yt-tags' &&
            (document.querySelector('input[name="analysis-mode"]:checked')?.value === 'transcript');
        return {
            isTranscript: isTranscriptActive,
            startEl: document.getElementById(isTranscriptActive ? 'transcript-start' : 'section-start'),
            endEl: document.getElementById(isTranscriptActive ? 'transcript-end' : 'section-end'),
            urlEl: document.getElementById(isTranscriptActive ? 'tags-url' : 'section-url')
        };
    }

    window.jumpToClipMarker = function(which = 'start') {
        stopClipPreviewLoop(false);
        stopClipAuditionEnd(false);
        const refs = getActiveTimelineRangeRefs();
        const targetSec = parseTimestampToSeconds((which === 'end' ? refs.endEl?.value : refs.startEl?.value) || '00:00:00');
        if (!seekPlayerTo(targetSec, false)) {
            logToConsole('[Timeline] Start playing the video first to enable jumping to markers.', 'system');
            return;
        }
        logToConsole(`[Timeline] Jumped playhead to ${which === 'end' ? 'OUT (End)' : 'IN (Start)'} marker: ${formatSecondsToHHMMSS(targetSec)}`, 'info');
    };

    window.auditionClipEnd = async function() {
        stopClipPreviewLoop(false);
        if (clipAuditionEndTimer) {
            stopClipAuditionEnd(true);
            return;
        }
        const refs = getActiveTimelineRangeRefs();
        const startSec = parseTimestampToSeconds(refs.startEl?.value);
        const endSec = parseTimestampToSeconds(refs.endEl?.value);
        if (endSec <= startSec) {
            logToConsole('[Test End] End Time must be after Start Time.', 'error');
            return;
        }
        const url = refs.urlEl?.value.trim() || getPreferredActiveUrl();
        if (url && (activePlayerType === 'none' || !mediaPlayerCard || mediaPlayerCard.classList.contains('hidden'))) {
            await embedVideoPlayer(url, 'auto');
            await new Promise(r => setTimeout(r, 700));
        }
        const auditionStart = Math.max(startSec, endSec - 3);
        if (!seekAndPlayPlayer(auditionStart)) {
            logToConsole('[Test End] Player is still loading. Press play in the video once, then click Test End.', 'system');
            return;
        }
        const btn = document.getElementById('btn-audition-end');
        if (btn) btn.classList.add('btn-preview-active');
        logToConsole(`[Test End] Playing final ${(endSec - auditionStart).toFixed(0)}s (${formatSecondsToHHMMSS(auditionStart)} → ${formatSecondsToHHMMSS(endSec)}) and auto-pausing at exact OUT marker...`, 'success');

        clipAuditionEndTimer = setInterval(() => {
            const curPos = getPlayerCurrentTime();
            const liveEnd = parseTimestampToSeconds(refs.endEl?.value);
            if (liveEnd > 0 && curPos >= liveEnd) {
                stopClipAuditionEnd(true);
                seekPlayerTo(liveEnd, false);
                logToConsole(`[Test End] Paused right at OUT marker (${formatSecondsToHHMMSS(liveEnd)}).`, 'info');
            }
        }, 120);
    };

    window.stepActivePlayer = function(deltaSec = 1) {
        const cur = getPlayerCurrentTime();
        const total = getPlayerDuration();
        let next = Math.max(0, cur + Number(deltaSec || 0));
        if (total > 0) next = Math.min(total, next);
        seekPlayerTo(next, false);
        const liveTimeElem = document.getElementById('player-live-time-display');
        if (liveTimeElem) liveTimeElem.textContent = formatSecondsToHHMMSS(next);
        updateClipTimelinePlayheadOnly(next);
    };

    window.setActivePlayerSpeed = function(rate = 1) {
        const r = Number(rate) || 1;
        document.querySelectorAll('#tl-speed-group .tl-speed-btn').forEach(btn => {
            btn.classList.toggle('active', Number(btn.dataset.rate) === r);
        });
        const html5Video = document.getElementById('direct-html5-player') || document.querySelector('#player-iframe-container video');
        if (html5Video) {
            try { html5Video.playbackRate = r; } catch (e) {}
            logToConsole(`[Player Speed] Playback speed set to ${r}x`, 'info');
            return;
        }
        if (activePlayerType === 'youtube' && ytPlayerInstance && typeof ytPlayerInstance.setPlaybackRate === 'function') {
            try { ytPlayerInstance.setPlaybackRate(r); } catch (e) {}
            logToConsole(`[Player Speed] YouTube playback speed set to ${r}x`, 'info');
            return;
        }
        if (activePlayerType === 'twitch') {
            logToConsole('[Player Speed] Twitch embed controls speed inside its gear icon (HTML5/Kick/YouTube support external speed pills).', 'system');
        }
    };

    window.markActiveTimelinePoint = function(targetType = 'start') {
        const refs = getActiveTimelineRangeRefs();
        if (refs.isTranscript) {
            window.markTranscriptTimestamp(targetType);
        } else {
            window.markCurrentTimestamp(targetType);
        }
    };

    // --- Interactive Visual VOD Clip Timeline Engine (IN/OUT Markers, Zoom, Pan, Minimap & Bookmarks) ---
    function getEffectiveTimelineDuration(startSec, endSec) {
        const realDur = getPlayerDuration();
        if (realDur > 0) return realDur;
        return Math.max(endSec * 1.25, startSec + 60, 120);
    }

    function getTimelineViewWindow(totalDur, startSec, endSec) {
        const safeTotal = Math.max(10, totalDur || 120);
        if (clipTimelineZoom === 'full') {
            clipTimelineViewStart = 0;
            clipTimelineViewEnd = safeTotal;
            return { viewStart: 0, viewEnd: safeTotal, span: safeTotal, isZoomed: false };
        }
        if (clipTimelineZoom === 'fit') {
            const clipLen = Math.max(1, endSec - startSec);
            const pad = Math.max(10, clipLen * 0.35);
            let vs = Math.max(0, startSec - pad);
            let ve = Math.min(safeTotal, endSec + pad);
            if (ve - vs < 20) {
                const center = (startSec + endSec) / 2;
                vs = Math.max(0, center - 10);
                ve = Math.min(safeTotal, vs + 20);
            }
            clipTimelineViewStart = vs;
            clipTimelineViewEnd = ve;
            return { viewStart: vs, viewEnd: ve, span: Math.max(1, ve - vs), isZoomed: (ve - vs) < safeTotal * 0.98 };
        }
        const zoomSpan = Math.min(safeTotal, Math.max(15, Number(clipTimelineZoom) || safeTotal));
        let vs = Math.max(0, Math.min(safeTotal - zoomSpan, clipTimelineViewStart));
        let ve = Math.min(safeTotal, vs + zoomSpan);
        clipTimelineViewStart = vs;
        clipTimelineViewEnd = ve;
        return { viewStart: vs, viewEnd: ve, span: Math.max(1, ve - vs), isZoomed: zoomSpan < safeTotal * 0.98 };
    }

    window.setClipTimelineZoom = function(zoomVal, centerSec = null) {
        const refs = getActiveTimelineRangeRefs();
        const startSec = parseTimestampToSeconds(refs.startEl?.value);
        const endSec = parseTimestampToSeconds(refs.endEl?.value);
        const totalDur = getEffectiveTimelineDuration(startSec, endSec);

        clipTimelineZoom = zoomVal;
        if (typeof zoomVal === 'number') {
            const anchor = centerSec !== null ? centerSec : (endSec > startSec ? (startSec + endSec) / 2 : getPlayerCurrentTime());
            const span = Math.min(totalDur, Math.max(15, zoomVal));
            clipTimelineViewStart = Math.max(0, Math.min(totalDur - span, anchor - span / 2));
        } else if (zoomVal === 'full') {
            clipTimelineViewStart = 0;
        }

        document.querySelectorAll('#clip-timeline-zoom-group .tl-zoom-btn').forEach(btn => {
            const dz = btn.dataset.zoom;
            const isMatch = (zoomVal === 'full' && dz === 'full') ||
                (zoomVal === 'fit' && dz === 'fit') ||
                (typeof zoomVal === 'number' && Number(dz) === zoomVal);
            btn.classList.toggle('active', isMatch);
        });
        renderClipTimeline();
    };

    function formatShortTick(sec, span) {
        const s = Math.max(0, Math.round(sec));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const rem = s % 60;
        if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
        return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }

    function updateClipTimelineBuffered() {
        const bufEl = document.getElementById('clip-timeline-buffered');
        const html5Video = document.getElementById('direct-html5-player');
        if (!bufEl || !html5Video || !html5Video.buffered || html5Video.buffered.length === 0) {
            if (bufEl) bufEl.style.width = '0%';
            return;
        }
        const span = Math.max(1, clipTimelineViewEnd - clipTimelineViewStart);
        const cur = html5Video.currentTime || 0;
        let bufEnd = 0;
        for (let i = 0; i < html5Video.buffered.length; i++) {
            const bStart = html5Video.buffered.start(i);
            const bEnd = html5Video.buffered.end(i);
            if (cur >= bStart - 2 && cur <= bEnd + 2) {
                bufEnd = bEnd;
                break;
            }
            if (bEnd > bufEnd) bufEnd = bEnd;
        }
        const pct = Math.min(100, Math.max(0, ((bufEnd - clipTimelineViewStart) / span) * 100));
        bufEl.style.width = `${pct}%`;
    }

    function updateClipTimelinePlayheadOnly(curSec) {
        const playheadEl = document.getElementById('clip-timeline-playhead');
        const miniPlayheadEl = document.getElementById('tl-minimap-playhead');
        const leftMiniPlayhead = document.getElementById('section-mini-playhead');
        const refs = getActiveTimelineRangeRefs();
        const startSec = parseTimestampToSeconds(refs.startEl?.value);
        const endSec = parseTimestampToSeconds(refs.endEl?.value);
        const totalDur = getEffectiveTimelineDuration(startSec, endSec);
        const span = Math.max(1, (clipTimelineViewEnd - clipTimelineViewStart) || totalDur);

        if (playheadEl) {
            const pct = ((curSec - clipTimelineViewStart) / span) * 100;
            playheadEl.style.left = `${Math.min(100, Math.max(0, pct))}%`;
            playheadEl.style.opacity = (pct >= -1 && pct <= 101) ? '1' : '0.25';
        }
        if (miniPlayheadEl && totalDur > 0) {
            miniPlayheadEl.style.left = `${Math.min(100, Math.max(0, (curSec / totalDur) * 100))}%`;
        }
        if (leftMiniPlayhead && totalDur > 0) {
            leftMiniPlayhead.style.left = `${Math.min(100, Math.max(0, (curSec / totalDur) * 100))}%`;
        }
    }

    function renderClipTimeline() {
        const panel = document.getElementById('clip-timeline-panel');
        if (!panel) return;
        const refs = getActiveTimelineRangeRefs();
        const startSec = Math.max(0, parseTimestampToSeconds(refs.startEl?.value));
        let endSec = Math.max(0, parseTimestampToSeconds(refs.endEl?.value));
        const realDur = getPlayerDuration();
        if (refs.isTranscript && (refs.endEl?.value || '').trim().toLowerCase() === 'full' && realDur > 0) {
            endSec = Math.floor(realDur);
        }
        const totalDur = getEffectiveTimelineDuration(startSec, endSec);
        const { viewStart, viewEnd, span, isZoomed } = getTimelineViewWindow(totalDur, startSec, endSec);

        // Update header badges
        const inTimeEl = document.getElementById('tl-in-time');
        const outTimeEl = document.getElementById('tl-out-time');
        const durPillEl = document.getElementById('tl-duration-pill');
        const totalPillEl = document.getElementById('tl-total-pill');
        if (inTimeEl) inTimeEl.textContent = formatSecondsToHHMMSS(startSec);
        if (outTimeEl) outTimeEl.textContent = formatSecondsToHHMMSS(endSec);
        if (durPillEl) {
            const d = Math.max(0, endSec - startSec);
            durPillEl.textContent = d >= 3600 ? formatSecondsToHHMMSS(d) : formatShortTick(d, d);
        }
        if (totalPillEl) {
            totalPillEl.textContent = realDur > 0 ? `VOD ${formatSecondsToHHMMSS(realDur)}` : 'VOD --:--:--';
        }

        // Convert seconds -> % of visible window
        const toPct = (sec) => ((sec - viewStart) / span) * 100;
        const startPctRaw = toPct(startSec);
        const endPctRaw = toPct(endSec);

        const selEl = document.getElementById('clip-timeline-selection');
        const selLabel = document.getElementById('tl-selection-label');
        const hStart = document.getElementById('clip-handle-start');
        const hEnd = document.getElementById('clip-handle-end');

        if (selEl) {
            const clampedLeft = Math.min(100, Math.max(0, startPctRaw));
            const clampedRight = Math.min(100, Math.max(0, endPctRaw));
            const width = Math.max(0, clampedRight - clampedLeft);
            selEl.style.left = `${clampedLeft}%`;
            selEl.style.width = `${width}%`;
            selEl.style.display = (endSec > startSec && clampedRight > 0 && clampedLeft < 100) ? 'flex' : 'none';
            if (selLabel) {
                const clipSec = Math.max(0, endSec - startSec);
                selLabel.textContent = width >= 8 ? (clipSec >= 3600 ? formatSecondsToHHMMSS(clipSec) : formatShortTick(clipSec, clipSec)) : '';
            }
        }
        if (hStart) {
            hStart.style.left = `${Math.min(100, Math.max(0, startPctRaw))}%`;
            hStart.classList.toggle('offscreen', startPctRaw < 0 || startPctRaw > 100);
        }
        if (hEnd) {
            hEnd.style.left = `${Math.min(100, Math.max(0, endPctRaw))}%`;
            hEnd.classList.toggle('offscreen', endPctRaw < 0 || endPctRaw > 100);
        }

        // Render time ruler ticks (~6 clean labels)
        const ticksEl = document.getElementById('clip-timeline-ticks');
        if (ticksEl) {
            const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
            const rawStep = span / 6;
            const step = steps.find(s => s >= rawStep) || 7200;
            const firstTick = Math.ceil(viewStart / step) * step;
            let html = '';
            for (let t = firstTick; t <= viewEnd; t += step) {
                const pct = toPct(t);
                if (pct < 3 || pct > 97) continue;
                html += `<span class="tl-tick" style="left:${pct.toFixed(2)}%">${formatShortTick(t, span)}</span>`;
            }
            ticksEl.innerHTML = html;
        }

        // Render queued Multi-Section bookmarks onto timeline
        const bookmarksEl = document.getElementById('clip-timeline-bookmarks');
        if (bookmarksEl && rangesListUl) {
            const multiUrl = document.getElementById('multi-url')?.value.trim() || '';
            const activeUrl = getPreferredActiveUrl();
            const showBookmarks = !multiUrl || !activeUrl || multiUrl === activeUrl;
            const items = showBookmarks ? Array.from(rangesListUl.querySelectorAll('.range-item')) : [];
            let bmHtml = '';
            items.forEach((li, idx) => {
                const r = li.dataset.range || '';
                const parts = r.split('-');
                if (parts.length !== 2) return;
                const bs = parseTimestampToSeconds(parts[0]);
                const be = parseTimestampToSeconds(parts[1]);
                if (be <= bs) return;
                const l = Math.min(100, Math.max(0, toPct(bs)));
                const right = Math.min(100, Math.max(0, toPct(be)));
                if (right <= 0 || l >= 100) return;
                bmHtml += `<div class="tl-bookmark-span" data-range="${escapeAttr(r)}" style="left:${l.toFixed(2)}%;width:${Math.max(0.6, right - l).toFixed(2)}%" title="Queued Clip #${idx + 1}: ${escapeAttr(r)} (click to load & jump)"></div>`;
            });
            bookmarksEl.innerHTML = bmHtml;
            bookmarksEl.querySelectorAll('.tl-bookmark-span').forEach(el => {
                el.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    const r = el.dataset.range || '';
                    const parts = r.split('-');
                    if (parts.length === 2 && refs.startEl && refs.endEl) {
                        manualStartEditActive = true;
                        if (playerBrowseSyncMode !== 'off') setPlayerBrowseSyncMode('off', { silent: true });
                        refs.startEl.value = parts[0].trim();
                        refs.endEl.value = parts[1].trim();
                        updateSectionDurationDisplay();
                        updateGeneratedCommand();
                        seekPlayerTo(parseTimestampToSeconds(parts[0]), false);
                    }
                });
            });
        }

        // Update Overview Minimap when zoomed in
        const minimapEl = document.getElementById('clip-timeline-minimap');
        if (minimapEl) {
            minimapEl.classList.toggle('hidden', !isZoomed);
            if (isZoomed && totalDur > 0) {
                const mmSel = document.getElementById('tl-minimap-selection');
                const mmVp = document.getElementById('tl-minimap-viewport');
                if (mmSel) {
                    const l = Math.min(100, Math.max(0, (startSec / totalDur) * 100));
                    const w = Math.min(100 - l, Math.max(0.6, ((Math.max(0, endSec - startSec)) / totalDur) * 100));
                    mmSel.style.left = `${l}%`;
                    mmSel.style.width = `${w}%`;
                }
                if (mmVp) {
                    const vl = Math.min(100, Math.max(0, (viewStart / totalDur) * 100));
                    const vw = Math.min(100 - vl, Math.max(2, (span / totalDur) * 100));
                    mmVp.style.left = `${vl}%`;
                    mmVp.style.width = `${vw}%`;
                }
            }
        }

        updateClipTimelinePlayheadOnly(getPlayerCurrentTime());
        updateClipTimelineBuffered();
        renderTwitchHeatmapOnTimeline();
    }

    // --- Twitch VOD Chat-Spike Heatmap on Timeline ---
    function clearTwitchChatHeatmap() {
        activeTwitchHeatmap = null;
        const wrap = document.getElementById('clip-timeline-heatmap-wrap');
        if (wrap) wrap.classList.add('hidden');
    }

    async function loadTwitchChatHeatmap(vodId) {
        if (!vodId || !/^\d{6,16}$/.test(String(vodId))) return;
        const wrap = document.getElementById('clip-timeline-heatmap-wrap');
        const statusEl = document.getElementById('tl-heatmap-status-text');
        const peaksEl = document.getElementById('clip-timeline-peaks-bar');
        const svgEl = document.getElementById('clip-timeline-heatmap-svg');
        if (!wrap) return;

        if (activeTwitchHeatmap && activeTwitchHeatmap.vodId === String(vodId)) {
            wrap.classList.remove('hidden');
            renderTwitchHeatmapOnTimeline();
            return;
        }

        wrap.classList.remove('hidden');
        if (statusEl) statusEl.textContent = 'Analyzing Twitch chat hype spikes...';
        if (peaksEl) peaksEl.innerHTML = '';
        if (svgEl) svgEl.innerHTML = '';

        try {
            const res = await fetch(`/api/twitch-chat-heatmap?vodId=${encodeURIComponent(vodId)}`);
            const data = await res.json();
            if (currentEmbeddedMediaId !== `vod_${vodId}`) return;
            if (!data || !data.success || !Array.isArray(data.buckets) || data.buckets.length === 0) {
                wrap.classList.add('hidden');
                return;
            }
            activeTwitchHeatmap = data;
            if (data.duration > 0 && knownMediaDuration <= 0) {
                knownMediaDuration = Math.floor(data.duration);
                knownMediaDurationUrl = lastActiveUrl;
            }
            if (statusEl) {
                statusEl.textContent = `Chat Hype Heatmap · Peak ${Math.round(data.maxRate || 0)} msg/min`;
            }
            renderClipTimeline();
            logToConsole(`[Chat Heatmap] Loaded ${data.buckets.length} chat velocity buckets (${data.peaks.length} hype peaks, max ${Math.round(data.maxRate)} msg/min)!`, 'success');
        } catch (e) {
            if (wrap) wrap.classList.add('hidden');
        }
    }

    window.jumpToChatHeatmapPeak = function(offsetSec, topToken = '') {
        const peak = Math.max(0, Math.floor(Number(offsetSec) || 0));
        // Jump 10s BEFORE chat explodes so you catch the actual streamer moment that triggered chat
        const jumpSec = Math.max(0, peak - 10);
        const startSec = Math.max(0, peak - 12);
        const totalDur = getPlayerDuration() || activeTwitchHeatmap?.duration || (peak + 60);
        const endSec = Math.min(Math.floor(totalDur), peak + 35);

        manualStartEditActive = true;
        if (playerBrowseSyncMode !== 'off') setPlayerBrowseSyncMode('off', { silent: true });
        if (sectionStartInput) sectionStartInput.value = formatSecondsToHHMMSS(startSec);
        if (sectionEndInput) sectionEndInput.value = formatSecondsToHHMMSS(Math.max(startSec + 5, endSec));
        updateSectionDurationDisplay();
        syncSectionTimesToTranscript();
        updateGeneratedCommand();
        seekAndPlayPlayer(jumpSec);
        logToConsole(`[Chat Peak] Jumped to ${formatSecondsToHHMMSS(jumpSec)} (10s before "${topToken || 'Hype'}" chat spike at ${formatSecondsToHHMMSS(peak)}) & framed IN/OUT markers!`, 'success');
    };

    function renderTwitchHeatmapOnTimeline() {
        const wrap = document.getElementById('clip-timeline-heatmap-wrap');
        const svgEl = document.getElementById('clip-timeline-heatmap-svg');
        const peaksEl = document.getElementById('clip-timeline-peaks-bar');
        const graphEl = document.getElementById('clip-timeline-heatmap-graph');
        if (!wrap || !svgEl) return;

        if (!activeTwitchHeatmap || !Array.isArray(activeTwitchHeatmap.buckets) || !activeTwitchHeatmap.buckets.length) {
            wrap.classList.add('hidden');
            return;
        }
        wrap.classList.remove('hidden');

        const viewStart = clipTimelineViewStart || 0;
        const viewEnd = Math.max(viewStart + 1, clipTimelineViewEnd || activeTwitchHeatmap.duration || 1);
        const span = Math.max(1, viewEnd - viewStart);
        const W = 1000;
        const H = 34;

        const pts = [];
        for (const b of activeTwitchHeatmap.buckets) {
            const x = ((b.offsetSec - viewStart) / span) * W;
            const y = H - 3 - Math.max(0, Math.min(1, b.normalized || 0)) * (H - 8);
            pts.push({ x, y, b });
        }

        // Build smooth area path clipped cleanly inside SVG viewport
        let lineD = '';
        let areaD = '';
        if (pts.length >= 2) {
            lineD = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
            for (let i = 1; i < pts.length; i++) {
                const prev = pts[i - 1];
                const cur = pts[i];
                const mx = ((prev.x + cur.x) / 2).toFixed(1);
                lineD += ` Q ${prev.x.toFixed(1)} ${prev.y.toFixed(1)}, ${mx} ${((prev.y + cur.y) / 2).toFixed(1)}`;
            }
            const last = pts[pts.length - 1];
            lineD += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
            areaD = `${lineD} L ${last.x.toFixed(1)} ${H} L ${pts[0].x.toFixed(1)} ${H} Z`;
        }

        const peakDots = (activeTwitchHeatmap.peaks || []).map(p => {
            const px = ((p.offsetSec - viewStart) / span) * W;
            if (px < -10 || px > W + 10) return '';
            const py = H - 3 - Math.max(0, Math.min(1, p.normalized || 0.8)) * (H - 8);
            return `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.2" fill="#f97316" stroke="#fff" stroke-width="1.4" />`;
        }).join('');

        svgEl.innerHTML = `
            <defs>
                <linearGradient id="tlHeatFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#f97316" stop-opacity="0.72" />
                    <stop offset="55%" stop-color="#9146ff" stop-opacity="0.42" />
                    <stop offset="100%" stop-color="#9146ff" stop-opacity="0.06" />
                </linearGradient>
                <linearGradient id="tlHeatStroke" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" stop-color="#a855f7" />
                    <stop offset="50%" stop-color="#f97316" />
                    <stop offset="100%" stop-color="#ec4899" />
                </linearGradient>
            </defs>
            ${areaD ? `<path d="${areaD}" fill="url(#tlHeatFill)" />` : ''}
            ${lineD ? `<path d="${lineD}" fill="none" stroke="url(#tlHeatStroke)" stroke-width="2" />` : ''}
            ${peakDots}
        `;

        if (peaksEl && !peaksEl.dataset.vodId || peaksEl?.dataset.vodId !== activeTwitchHeatmap.vodId) {
            if (peaksEl) {
                peaksEl.dataset.vodId = activeTwitchHeatmap.vodId;
                const peakChips = (activeTwitchHeatmap.peaks || []).slice(0, 5).map(p => `
                    <button type="button" class="tl-peak-chip" onclick="jumpToChatHeatmapPeak(${p.offsetSec}, '${escapeAttr(p.topToken || 'Hype')}')" title="Jump to ${p.timeStr} (${Math.round(p.ratePerMin)} msg/min · Top: ${escapeAttr(p.topToken || 'Hype')})">
                        <span>🔥 ${p.timeStr}</span>
                        <span class="peak-tok">${escapeHtml(p.topToken || '')}</span>
                    </button>
                `).join('');
                peaksEl.innerHTML = peakChips || '<span style="font-size:10px;color:var(--text-muted);">Steady chat activity</span>';
            }
        }

        if (graphEl && !graphEl.dataset.boundClick) {
            graphEl.dataset.boundClick = '1';
            graphEl.addEventListener('click', (ev) => {
                if (!activeTwitchHeatmap) return;
                const rect = graphEl.getBoundingClientRect();
                const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / Math.max(1, rect.width)));
                const vs = clipTimelineViewStart || 0;
                const ve = Math.max(vs + 1, clipTimelineViewEnd || activeTwitchHeatmap.duration || 1);
                const clickedSec = Math.floor(vs + ratio * (ve - vs));
                // Find nearest bucket token for helpful log
                let nearestTok = '';
                let bestDist = Infinity;
                for (const b of activeTwitchHeatmap.buckets) {
                    const d = Math.abs(b.offsetSec - clickedSec);
                    if (d < bestDist) { bestDist = d; nearestTok = b.topToken || ''; }
                }
                jumpToChatHeatmapPeak(clickedSec, nearestTok);
            });
        }
    }

    // --- VOD Emote Fetcher & Built-In Twitch Emote Studio (Browser MediaPipe WebGL 52-Blendshapes) ---
    const EMOTE_ARCHETYPES = {
        pog:   { id: 'pog',   label: '😲 Pog / Shock', short: 'Pog' },
        laugh: { id: 'laugh', label: '😂 Laugh / KEKW', short: 'KEKW' },
        rage:  { id: 'rage',  label: '😡 Rage', short: 'Rage' },
        sadge: { id: 'sadge', label: '😢 Sadge', short: 'Sadge' },
        sus:   { id: 'sus',   label: '🤨 Sus', short: 'Sus' },
        smug:  { id: 'smug',  label: '😏 Smug', short: 'Smug' },
        kiss:  { id: 'kiss',  label: '😗 Ooo / Kiss', short: 'Kiss' }
    };

    let mpVisionModule = null;
    let mpFilesetResolver = null;
    let mpFaceLandmarker = null;
    let mpSelfieSegmenter = null;
    let activeEmoteScanController = null;
    let emoteCandidates = [];
    let activeEmoteFilter = 'all';
    let selectedEmoteCandidate = null;
    let emoteBgRemovalEnabled = false;
    let emoteOutlineColor = 'none';
    let emoteBgMaskCacheKey = '';
    let emoteBgCutoutCanvasCache = null;
    let emoteSourceUrl = '';
    let emoteSourceCamRegion = 'full';

    async function ensureMediaPipeBase() {
        if (!mpVisionModule) {
            mpVisionModule = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/+esm');
        }
        if (!mpFilesetResolver) {
            mpFilesetResolver = await mpVisionModule.FilesetResolver.forVisionTasks(
                'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
            );
        }
        return { mpVisionModule, mpFilesetResolver };
    }

    async function ensureMediaPipeFaceLandmarker() {
        if (mpFaceLandmarker) return mpFaceLandmarker;
        const { mpVisionModule: mp, mpFilesetResolver: vision } = await ensureMediaPipeBase();
        const modelUrl = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
        try {
            mpFaceLandmarker = await mp.FaceLandmarker.createFromOptions(vision, {
                baseOptions: { modelAssetPath: modelUrl, delegate: 'GPU' },
                outputFaceBlendshapes: true,
                runningMode: 'IMAGE',
                numFaces: 2
            });
        } catch (gpuErr) {
            mpFaceLandmarker = await mp.FaceLandmarker.createFromOptions(vision, {
                baseOptions: { modelAssetPath: modelUrl, delegate: 'CPU' },
                outputFaceBlendshapes: true,
                runningMode: 'IMAGE',
                numFaces: 2
            });
        }
        return mpFaceLandmarker;
    }

    async function ensureMediaPipeSelfieSegmenter() {
        if (mpSelfieSegmenter) return mpSelfieSegmenter;
        const { mpVisionModule: mp, mpFilesetResolver: vision } = await ensureMediaPipeBase();
        const segUrl = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
        try {
            mpSelfieSegmenter = await mp.ImageSegmenter.createFromOptions(vision, {
                baseOptions: { modelAssetPath: segUrl, delegate: 'GPU' },
                runningMode: 'IMAGE',
                outputCategoryMask: false,
                outputConfidenceMasks: true
            });
        } catch (gpuErr) {
            mpSelfieSegmenter = await mp.ImageSegmenter.createFromOptions(vision, {
                baseOptions: { modelAssetPath: segUrl, delegate: 'CPU' },
                runningMode: 'IMAGE',
                outputCategoryMask: false,
                outputConfidenceMasks: true
            });
        }
        return mpSelfieSegmenter;
    }

    function loadImageFromDataUrl(dataUrl) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error('Failed loading sampled frame'));
            img.src = dataUrl;
        });
    }

    function computeFaceSharpness(img, box) {
        const c = document.createElement('canvas');
        const sz = 64;
        c.width = sz;
        c.height = sz;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, box.x, box.y, box.size, box.size, 0, 0, sz, sz);
        const data = ctx.getImageData(0, 0, sz, sz).data;
        const gray = new Float32Array(sz * sz);
        for (let i = 0; i < sz * sz; i++) {
            gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
        }
        let sum = 0, sumSq = 0, count = 0;
        for (let y = 1; y < sz - 1; y++) {
            for (let x = 1; x < sz - 1; x++) {
                const idx = y * sz + x;
                const lap = -4 * gray[idx] + gray[idx - 1] + gray[idx + 1] + gray[idx - sz] + gray[idx + sz];
                sum += lap;
                sumSq += lap * lap;
                count++;
            }
        }
        const mean = sum / Math.max(1, count);
        return Math.max(0, (sumSq / Math.max(1, count)) - mean * mean);
    }

    function classifyBlendshapesForEmote(categories) {
        const bs = {};
        for (const cat of (categories || [])) {
            bs[cat.categoryName] = Number(cat.score) || 0;
        }
        const g = (k) => bs[k] || 0;
        const smileAvg = (g('mouthSmileLeft') + g('mouthSmileRight')) / 2;
        const smileDiff = Math.abs(g('mouthSmileLeft') - g('mouthSmileRight'));
        const eyeWideAvg = (g('eyeWideLeft') + g('eyeWideRight')) / 2;
        const cheekSquintAvg = (g('cheekSquintLeft') + g('cheekSquintRight')) / 2;
        const browDownAvg = (g('browDownLeft') + g('browDownRight')) / 2;
        const noseSneerAvg = (g('noseSneerLeft') + g('noseSneerRight')) / 2;
        const mouthUpperAvg = (g('mouthUpperUpLeft') + g('mouthUpperUpRight')) / 2;
        const frownAvg = (g('mouthFrownLeft') + g('mouthFrownRight')) / 2;
        const browOuterDiff = Math.abs(g('browOuterUpLeft') - g('browOuterUpRight'));
        const eyeSquintAvg = (g('eyeSquintLeft') + g('eyeSquintRight')) / 2;
        const sideLook = Math.max(g('eyeLookOutLeft'), g('eyeLookOutRight'), g('eyeLookInLeft'), g('eyeLookInRight'));

        const scores = {
            pog:   g('jawOpen') * 0.48 + eyeWideAvg * 0.34 + g('browInnerUp') * 0.18,
            laugh: smileAvg * 0.46 + cheekSquintAvg * 0.30 + g('jawOpen') * 0.24,
            rage:  browDownAvg * 0.42 + noseSneerAvg * 0.24 + g('jawOpen') * 0.18 + mouthUpperAvg * 0.16,
            sadge: g('browInnerUp') * 0.42 + frownAvg * 0.40 + g('mouthPucker') * 0.18,
            sus:   browOuterDiff * 0.40 + eyeSquintAvg * 0.28 + sideLook * 0.32,
            smug:  smileDiff * 0.50 + Math.max(g('mouthSmileLeft'), g('mouthSmileRight')) * 0.28 + Math.max(g('browOuterUpLeft'), g('browOuterUpRight')) * 0.22,
            kiss:  g('mouthPucker') * 0.65 + g('mouthFunnel') * 0.35
        };

        let bestKey = 'pog';
        let bestScore = 0;
        for (const [k, sc] of Object.entries(scores)) {
            if (sc > bestScore) {
                bestScore = sc;
                bestKey = k;
            }
        }
        return { archetype: bestKey, rawScore: bestScore, scores };
    }

    function computeSquareFaceCrop(landmarks, imgW, imgH) {
        let minX = 1, maxX = 0, minY = 1, maxY = 0;
        for (const pt of landmarks) {
            if (pt.x < minX) minX = pt.x;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.y > maxY) maxY = pt.y;
        }
        const fw = Math.max(0.01, (maxX - minX) * imgW);
        const fh = Math.max(0.01, (maxY - minY) * imgH);
        const cx = ((minX + maxX) / 2) * imgW;
        // Shift slightly upward to capture forehead/hair nicely for Twitch emotes
        const cy = ((minY + maxY) / 2) * imgH - fh * 0.08;
        const size = Math.min(Math.min(imgW, imgH), Math.max(fw, fh) * 1.65);
        const x = Math.max(0, Math.min(imgW - size, cx - size / 2));
        const y = Math.max(0, Math.min(imgH - size, cy - size / 2));
        return {
            x, y, size, imgW, imgH,
            faceWidthRatio: fw / Math.max(1, imgW)
        };
    }

    function createFaceThumbDataUrl(img, box, size = 160) {
        const c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        const ctx = c.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, box.x, box.y, box.size, box.size, 0, 0, size, size);
        return c.toDataURL('image/jpeg', 0.88);
    }

    window.updateEmoteScopeUI = function() {
        const scope = document.getElementById('emote-scan-scope')?.value || 'range';
        const row = document.getElementById('emote-range-row');
        if (row) row.style.opacity = scope === 'vod_smart' ? '0.65' : '1';
        updateGeneratedCommand();
    };

    window.syncEmoteRangeFromTimeline = function() {
        const sVal = document.getElementById('section-start')?.value.trim();
        const eVal = document.getElementById('section-end')?.value.trim();
        const eStart = document.getElementById('emote-start');
        const eEnd = document.getElementById('emote-end');
        if (eStart && sVal) eStart.value = sVal;
        if (eEnd && eVal) eEnd.value = eVal;
        const sUrl = document.getElementById('section-url')?.value.trim() || getPreferredActiveUrl();
        const eUrl = document.getElementById('emote-url');
        if (eUrl && sUrl) eUrl.value = sUrl;
        updateGeneratedCommand();
        logToConsole(`[Emote Fetcher] Synced VOD & range (${eStart?.value} → ${eEnd?.value}) from timeline!`, 'info');
    };

    window.closeEmoteStudioCard = function() {
        cancelEmoteScan();
        document.getElementById('emote-studio-card')?.classList.add('hidden');
    };

    window.cancelEmoteScan = function() {
        if (activeEmoteScanController) {
            try { activeEmoteScanController.abort(); } catch (e) {}
            activeEmoteScanController = null;
        }
        document.getElementById('btn-cancel-emote-scan')?.classList.add('hidden');
    };

    function updateEmoteCandidateBadges() {
        const total = emoteCandidates.length;
        const foundBadge = document.getElementById('emote-found-count-badge');
        const navBadge = document.getElementById('nav-emote-count-badge');
        if (foundBadge) foundBadge.textContent = `${total} expression${total === 1 ? '' : 's'}`;
        if (navBadge) {
            navBadge.textContent = String(total);
            navBadge.classList.toggle('hidden', total === 0);
        }
    }

    function renderEmoteCandidatesGrid() {
        const grid = document.getElementById('emote-candidates-grid');
        if (!grid) return;
        const filtered = activeEmoteFilter === 'all'
            ? emoteCandidates
            : emoteCandidates.filter(c => c.archetype === activeEmoteFilter);

        if (filtered.length === 0) {
            grid.innerHTML = `<div class="emote-cand-empty">No ${activeEmoteFilter === 'all' ? 'expressive face frames' : (EMOTE_ARCHETYPES[activeEmoteFilter]?.label || activeEmoteFilter) + ' frames'} matched yet. Try scanning a different segment or selecting your streamer's webcam corner.</div>`;
            return;
        }

        grid.innerHTML = filtered.map(c => {
            const meta = EMOTE_ARCHETYPES[c.archetype] || { label: '✨ Reaction' };
            const isSel = selectedEmoteCandidate && selectedEmoteCandidate.id === c.id;
            const pct = Math.min(99, Math.max(15, Math.round(c.displayScore * 100)));
            return `
                <div class="emote-cand-card${isSel ? ' selected' : ''}" data-cand-id="${escapeAttr(c.id)}" onclick="selectEmoteCandidate('${escapeAttr(c.id)}')">
                    <div class="emote-cand-thumb">
                        <img src="${escapeAttr(c.thumbUrl)}" alt="${escapeAttr(meta.label)}">
                        <span class="emote-cand-score">${pct}%</span>
                        <span class="emote-cand-ts">${escapeHtml(c.timeStr)}</span>
                    </div>
                    <div class="emote-cand-info">
                        <span>${meta.label}</span>
                        <i class="fa-solid fa-wand-magic-sparkles" style="color:var(--accent-purple-light);font-size:11px;"></i>
                    </div>
                </div>`;
        }).join('');
    }

    window.filterEmoteCandidates = function(exprKey = 'all') {
        activeEmoteFilter = exprKey;
        document.querySelectorAll('#emote-filter-pills .emote-filter-pill').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.expr === exprKey);
        });
        renderEmoteCandidatesGrid();
    };

    function mergeEmoteCandidate(cand) {
        // Deduplicate adjacent frames of the same expression within 2.5s — keep only the single sharpest peak
        const existingIdx = emoteCandidates.findIndex(
            e => e.archetype === cand.archetype && Math.abs(e.timestampSec - cand.timestampSec) <= 2.5
        );
        if (existingIdx !== -1) {
            if (cand.rankScore > emoteCandidates[existingIdx].rankScore) {
                emoteCandidates[existingIdx] = cand;
            }
        } else {
            emoteCandidates.push(cand);
        }
        emoteCandidates.sort((a, b) => b.rankScore - a.rankScore);
        if (emoteCandidates.length > 36) emoteCandidates = emoteCandidates.slice(0, 36);
        updateEmoteCandidateBadges();
        renderEmoteCandidatesGrid();
    }

    window.startVodEmoteScan = async function() {
        const urlInput = document.getElementById('emote-url');
        let url = (urlInput?.value || '').trim() || getPreferredActiveUrl();
        if (!url || !/^https?:\/\//i.test(url)) {
            logToConsole('[Emote Fetcher] Please paste or load a Twitch, Kick, or YouTube VOD URL first.', 'error');
            return;
        }
        if (urlInput && !urlInput.value.trim()) urlInput.value = url;

        const scope = document.getElementById('emote-scan-scope')?.value || 'range';
        const camRegion = document.getElementById('emote-cam-region')?.value || 'full';
        const maxFrames = parseInt(document.getElementById('emote-frame-budget')?.value || '60', 10) || 60;
        let startStr = (document.getElementById('emote-start')?.value || '00:00:00').trim();
        let endStr = (document.getElementById('emote-end')?.value || '00:02:00').trim();
        let priorityTimestamps = [];

        if (scope === 'vod_smart') {
            const totalDur = Math.floor(getPlayerDuration() || activeTwitchHeatmap?.duration || 0);
            if (totalDur > 60) {
                startStr = '00:00:00';
                endStr = formatSecondsToHHMMSS(totalDur);
            }
            if (activeTwitchHeatmap && Array.isArray(activeTwitchHeatmap.peaks) && activeTwitchHeatmap.peaks.length > 0) {
                priorityTimestamps = activeTwitchHeatmap.peaks.map(p => Math.max(0, p.offsetSec - 6));
            }
        }

        const card = document.getElementById('emote-studio-card');
        const progWrap = document.getElementById('emote-scan-progress-wrap');
        const statusEl = document.getElementById('emote-scan-status');
        const pctEl = document.getElementById('emote-scan-pct');
        const barFill = document.getElementById('emote-scan-bar-fill');
        const cancelBtn = document.getElementById('btn-cancel-emote-scan');

        emoteSourceUrl = url;
        emoteSourceCamRegion = camRegion;
        emoteCandidates = [];
        selectedEmoteCandidate = null;
        activeEmoteFilter = 'all';
        document.getElementById('emote-editor-panel')?.classList.add('hidden');
        filterEmoteCandidates('all');
        updateEmoteCandidateBadges();

        cancelEmoteScan();
        activeEmoteScanController = new AbortController();

        if (card) {
            card.classList.remove('hidden');
            card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        if (progWrap) progWrap.classList.remove('hidden');
        if (cancelBtn) cancelBtn.classList.remove('hidden');
        if (barFill) barFill.style.width = '5%';
        if (pctEl) pctEl.textContent = '5%';
        if (statusEl) statusEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Loading MediaPipe 52-Blendshape Face AI (WebGL)...';

        try {
            const detector = await ensureMediaPipeFaceLandmarker();
            if (!activeEmoteScanController || activeEmoteScanController.signal.aborted) return;

            if (statusEl) statusEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sampling VOD frames from server & scoring expressions live...';
            if (barFill) barFill.style.width = '12%';
            if (pctEl) pctEl.textContent = '12%';

            const response = await fetch('/api/emote-sample-frames', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url, start: startStr, end: endStr, maxFrames, camRegion, priorityTimestamps }),
                signal: activeEmoteScanController.signal
            });

            if (!response.ok || !response.body) {
                const errObj = await response.json().catch(() => ({}));
                throw new Error(errObj.error || `Server responded HTTP ${response.status}`);
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let processedFrames = 0;

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop();

                for (const line of lines) {
                    if (!line.trim()) continue;
                    let evt;
                    try { evt = JSON.parse(line.trim()); } catch (e) { continue; }

                    if (evt.type === 'status') {
                        if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${escapeHtml(evt.message || 'Sampling...')}`;
                    } else if (evt.type === 'error') {
                        throw new Error(evt.error || 'Frame sampling error');
                    } else if (evt.type === 'frame' && evt.dataUrl) {
                        processedFrames += 1;
                        const pct = Math.min(98, Math.round(12 + (evt.index / Math.max(1, evt.total || maxFrames)) * 86));
                        if (barFill) barFill.style.width = `${pct}%`;
                        if (pctEl) pctEl.textContent = `${pct}%`;
                        if (statusEl) {
                            statusEl.innerHTML = `<i class="fa-solid fa-brain"></i> Analyzing frame ${evt.index}/${evt.total || maxFrames} (${evt.timeStr}) · ${emoteCandidates.length} expressions found`;
                        }

                        try {
                            const img = await loadImageFromDataUrl(evt.dataUrl);
                            const result = detector.detect(img);
                            const faceList = result?.faceLandmarks || [];
                            const bsList = result?.faceBlendshapes || [];

                            let bestFaceIdx = -1;
                            let bestFaceRatio = 0;
                            for (let fi = 0; fi < faceList.length; fi++) {
                                const box = computeSquareFaceCrop(faceList[fi], img.naturalWidth, img.naturalHeight);
                                // Ignore tiny background/HUD faces (< 6% of sampled frame width)
                                if (box.faceWidthRatio >= 0.06 && box.faceWidthRatio > bestFaceRatio) {
                                    bestFaceRatio = box.faceWidthRatio;
                                    bestFaceIdx = fi;
                                }
                            }

                            if (bestFaceIdx !== -1 && bsList[bestFaceIdx]?.categories) {
                                const box = computeSquareFaceCrop(faceList[bestFaceIdx], img.naturalWidth, img.naturalHeight);
                                const sharpness = computeFaceSharpness(img, box);
                                // Reject badly smeared/black frames
                                if (sharpness >= 18) {
                                    const classified = classifyBlendshapesForEmote(bsList[bestFaceIdx].categories);
                                    if (classified.rawScore >= 0.16) {
                                        const sharpBoost = Math.min(1.25, 0.75 + Math.log10(sharpness + 10) * 0.2);
                                        const rankScore = classified.rawScore * sharpBoost;
                                        const displayScore = Math.min(0.99, classified.rawScore * 1.45);
                                        const thumbUrl = createFaceThumbDataUrl(img, box, 160);
                                        mergeEmoteCandidate({
                                            id: `em_${evt.index}_${Math.round(evt.timestampSec * 10)}`,
                                            timestampSec: evt.timestampSec,
                                            timeStr: evt.timeStr,
                                            archetype: classified.archetype,
                                            rawScore: classified.rawScore,
                                            displayScore,
                                            rankScore,
                                            sharpness,
                                            box,
                                            frameDataUrl: evt.dataUrl,
                                            thumbUrl
                                        });
                                    }
                                }
                            }
                        } catch (frameErr) {
                            // Skip individual corrupted frame cleanly
                        }
                    }
                }
            }

            if (barFill) barFill.style.width = '100%';
            if (pctEl) pctEl.textContent = '100%';
            if (statusEl) {
                statusEl.innerHTML = `<i class="fa-solid fa-circle-check" style="color:#22c55e;"></i> Scanned ${processedFrames} frames — found ${emoteCandidates.length} peak emote expression${emoteCandidates.length === 1 ? '' : 's'}! Click any face to edit &amp; export.`;
            }
            if (emoteCandidates.length > 0) {
                selectEmoteCandidate(emoteCandidates[0].id);
            }
            logToConsole(`[Emote Fetcher] Scan complete: analyzed ${processedFrames} frames and extracted ${emoteCandidates.length} peak expressions!`, 'success');
        } catch (err) {
            if (err && err.name === 'AbortError') {
                if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-stop" style="color:#f59e0b;"></i> Scan stopped (${emoteCandidates.length} expressions kept).`;
                logToConsole('[Emote Fetcher] Scan cancelled by user.', 'system');
            } else {
                if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation" style="color:#ef4444;"></i> ${escapeHtml(err.message || 'Emote scan failed')}`;
                logToConsole(`[Emote Fetcher Error] ${err.message}`, 'error');
            }
        } finally {
            activeEmoteScanController = null;
            if (cancelBtn) cancelBtn.classList.add('hidden');
        }
    };

    window.grabCurrentFrameToEmoteStudio = async function() {
        const url = document.getElementById('emote-url')?.value.trim() || getPreferredActiveUrl();
        if (!url || !/^https?:\/\//i.test(url)) {
            logToConsole('[Emote Studio] Load or paste a VOD URL first.', 'error');
            return;
        }
        const curSec = Math.floor(getPlayerCurrentTime() || parseTimestampToSeconds(document.getElementById('emote-start')?.value) || 0);
        const tsStr = formatSecondsToHHMMSS(curSec);
        const card = document.getElementById('emote-studio-card');
        if (card) card.classList.remove('hidden');
        logToConsole(`[Emote Studio] Grabbing frame at ${tsStr} for Twitch Emote Editor...`, 'info');

        try {
            const res = await fetch('/api/fetch-thumbnail', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url, timestamp: tsStr, format: 'jpg' })
            });
            const data = await res.json();
            if (!data || !data.success || !data.thumbnailUrl) {
                throw new Error(data?.error || 'Could not capture frame at this timestamp');
            }
            const img = await loadImageFromDataUrl(data.thumbnailUrl);
            let box = {
                x: Math.max(0, (img.naturalWidth - Math.min(img.naturalWidth, img.naturalHeight)) / 2),
                y: Math.max(0, (img.naturalHeight - Math.min(img.naturalWidth, img.naturalHeight)) / 2),
                size: Math.min(img.naturalWidth, img.naturalHeight),
                imgW: img.naturalWidth,
                imgH: img.naturalHeight,
                faceWidthRatio: 0.4
            };
            let archetype = 'pog';
            let displayScore = 0.85;
            try {
                const detector = await ensureMediaPipeFaceLandmarker();
                const resDet = detector.detect(img);
                if (resDet?.faceLandmarks?.[0]) {
                    box = computeSquareFaceCrop(resDet.faceLandmarks[0], img.naturalWidth, img.naturalHeight);
                    if (resDet?.faceBlendshapes?.[0]?.categories) {
                        const cls = classifyBlendshapesForEmote(resDet.faceBlendshapes[0].categories);
                        archetype = cls.archetype;
                        displayScore = Math.min(0.99, Math.max(0.5, cls.rawScore * 1.45));
                    }
                }
            } catch (e) {}

            emoteSourceUrl = url;
            emoteSourceCamRegion = 'full';
            const cand = {
                id: `manual_${Date.now()}`,
                timestampSec: curSec,
                timeStr: tsStr,
                archetype,
                rawScore: displayScore,
                displayScore,
                rankScore: 10,
                sharpness: 100,
                box,
                frameDataUrl: data.thumbnailUrl,
                thumbUrl: createFaceThumbDataUrl(img, box, 160)
            };
            emoteCandidates.unshift(cand);
            updateEmoteCandidateBadges();
            renderEmoteCandidatesGrid();
            selectEmoteCandidate(cand.id);
            card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch (err) {
            logToConsole(`[Emote Studio Error] ${err.message}`, 'error');
        }
    };

    window.selectEmoteCandidate = async function(candId) {
        const cand = emoteCandidates.find(c => c.id === candId);
        if (!cand) return;
        selectedEmoteCandidate = cand;
        emoteBgMaskCacheKey = '';
        emoteBgCutoutCanvasCache = null;

        if (!cand._imgObj) {
            cand._imgObj = await loadImageFromDataUrl(cand.frameDataUrl);
        }

        const editor = document.getElementById('emote-editor-panel');
        const exprBadge = document.getElementById('emote-editor-expr-badge');
        const timeEl = document.getElementById('emote-editor-time');
        const zoomEl = document.getElementById('emote-zoom-slider');
        const oxEl = document.getElementById('emote-offset-x');
        const oyEl = document.getElementById('emote-offset-y');

        if (zoomEl) zoomEl.value = '1.0';
        if (oxEl) oxEl.value = '0';
        if (oyEl) oyEl.value = '0';
        if (exprBadge) {
            const meta = EMOTE_ARCHETYPES[cand.archetype] || { label: '✨ Reaction' };
            exprBadge.textContent = `${meta.label} · ${Math.round(cand.displayScore * 100)}%`;
        }
        if (timeEl) timeEl.textContent = cand.timeStr;
        if (editor) editor.classList.remove('hidden');

        renderEmoteCandidatesGrid();
        await renderSelectedEmotePreview();
    };

    window.jumpToSelectedEmoteTimestamp = function() {
        if (!selectedEmoteCandidate) return;
        seekPlayerTo(selectedEmoteCandidate.timestampSec, false);
        logToConsole(`[Emote Studio] Jumped VOD player to ${selectedEmoteCandidate.timeStr}`, 'info');
    };

    function getEffectiveEmoteCropBox(cand) {
        const zoom = parseFloat(document.getElementById('emote-zoom-slider')?.value || '1.0') || 1.0;
        const oxPct = (parseFloat(document.getElementById('emote-offset-x')?.value || '0') || 0) / 100;
        const oyPct = (parseFloat(document.getElementById('emote-offset-y')?.value || '0') || 0) / 100;
        const b = cand.box;
        const size = Math.min(Math.min(b.imgW, b.imgH), Math.max(24, b.size / zoom));
        const cx = b.x + b.size / 2 + oxPct * b.size;
        const cy = b.y + b.size / 2 + oyPct * b.size;
        const x = Math.max(0, Math.min(b.imgW - size, cx - size / 2));
        const y = Math.max(0, Math.min(b.imgH - size, cy - size / 2));
        return {
            x, y, size,
            norm: {
                x: x / Math.max(1, b.imgW),
                y: y / Math.max(1, b.imgH),
                w: size / Math.max(1, b.imgW),
                h: size / Math.max(1, b.imgH)
            }
        };
    }

    async function buildBaseEmoteCanvas512() {
        if (!selectedEmoteCandidate || !selectedEmoteCandidate._imgObj) return null;
        const cand = selectedEmoteCandidate;
        const crop = getEffectiveEmoteCropBox(cand);
        const S = 512;

        const cacheKey = `${cand.id}:${crop.x.toFixed(1)}:${crop.y.toFixed(1)}:${crop.size.toFixed(1)}:${emoteBgRemovalEnabled}`;
        let subjectCanvas;

        if (emoteBgRemovalEnabled && emoteBgMaskCacheKey === cacheKey && emoteBgCutoutCanvasCache) {
            subjectCanvas = emoteBgCutoutCanvasCache;
        } else {
            subjectCanvas = document.createElement('canvas');
            subjectCanvas.width = S;
            subjectCanvas.height = S;
            const sCtx = subjectCanvas.getContext('2d', { willReadFrequently: true });
            sCtx.imageSmoothingEnabled = true;
            sCtx.imageSmoothingQuality = 'high';
            sCtx.drawImage(cand._imgObj, crop.x, crop.y, crop.size, crop.size, 0, 0, S, S);

            if (emoteBgRemovalEnabled) {
                try {
                    const seg = await ensureMediaPipeSelfieSegmenter();
                    const segResult = seg.segment(subjectCanvas);
                    const masks = segResult?.confidenceMasks;
                    if (masks && masks.length > 0) {
                        // Selfie segmenter confidence mask (person channel)
                        const maskObj = masks.length > 1 ? masks[1] : masks[0];
                        const maskData = maskObj.getAsFloat32Array();
                        const mW = maskObj.width;
                        const mH = maskObj.height;
                        const imgData = sCtx.getImageData(0, 0, S, S);
                        const px = imgData.data;
                        for (let y = 0; y < S; y++) {
                            const my = Math.min(mH - 1, Math.floor((y / S) * mH));
                            for (let x = 0; x < S; x++) {
                                const mx = Math.min(mW - 1, Math.floor((x / S) * mW));
                                const conf = maskData[my * mW + mx];
                                // Smooth feathered alpha cut for clean hair/shoulder edges
                                const alpha = conf <= 0.30 ? 0 : (conf >= 0.72 ? 255 : Math.round(((conf - 0.30) / 0.42) * 255));
                                px[(y * S + x) * 4 + 3] = alpha;
                            }
                        }
                        sCtx.putImageData(imgData, 0, 0);
                    }
                    emoteBgMaskCacheKey = cacheKey;
                    emoteBgCutoutCanvasCache = subjectCanvas;
                } catch (segErr) {
                    logToConsole(`[Emote BG] Selfie segmenter notice: ${segErr.message}`, 'system');
                }
            }
        }

        const out = document.createElement('canvas');
        out.width = S;
        out.height = S;
        const oCtx = out.getContext('2d');
        const outlineThickness = parseInt(document.getElementById('emote-outline-slider')?.value || '5', 10) || 5;

        if (emoteOutlineColor !== 'none' && outlineThickness > 0) {
            // Crisp die-cut sticker outline via circular alpha silhouette dilation
            const sil = document.createElement('canvas');
            sil.width = S;
            sil.height = S;
            const silCtx = sil.getContext('2d');
            silCtx.drawImage(subjectCanvas, 0, 0);
            silCtx.globalCompositeOperation = 'source-in';
            silCtx.fillStyle = emoteOutlineColor;
            silCtx.fillRect(0, 0, S, S);

            const r = outlineThickness * 2.4;
            const pad = Math.ceil(r + 2);
            const inner = S - pad * 2;
            const steps = 16;
            for (let i = 0; i < steps; i++) {
                const ang = (i / steps) * Math.PI * 2;
                oCtx.drawImage(sil, pad + Math.cos(ang) * r, pad + Math.sin(ang) * r, inner, inner);
            }
            oCtx.drawImage(subjectCanvas, pad, pad, inner, inner);
        } else {
            oCtx.drawImage(subjectCanvas, 0, 0);
        }
        return out;
    }

    function downsampleEmoteCanvas(srcCanvas, targetSize) {
        let cur = srcCanvas;
        while (cur.width / 2 >= targetSize) {
            const next = document.createElement('canvas');
            next.width = Math.round(cur.width / 2);
            next.height = Math.round(cur.height / 2);
            const ctx = next.getContext('2d');
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(cur, 0, 0, next.width, next.height);
            cur = next;
        }
        if (cur.width === targetSize) return cur;
        const fin = document.createElement('canvas');
        fin.width = targetSize;
        fin.height = targetSize;
        const fCtx = fin.getContext('2d');
        fCtx.imageSmoothingEnabled = true;
        fCtx.imageSmoothingQuality = 'high';
        fCtx.drawImage(cur, 0, 0, targetSize, targetSize);
        return fin;
    }

    let emotePreviewRenderSeq = 0;
    window.renderSelectedEmotePreview = async function() {
        const seq = ++emotePreviewRenderSeq;
        const zoomEl = document.getElementById('emote-zoom-slider');
        const oxEl = document.getElementById('emote-offset-x');
        const oyEl = document.getElementById('emote-offset-y');
        if (document.getElementById('emote-zoom-val')) document.getElementById('emote-zoom-val').textContent = `${Number(zoomEl?.value || 1).toFixed(2)}x`;
        if (document.getElementById('emote-ox-val')) document.getElementById('emote-ox-val').textContent = `${oxEl?.value || 0}%`;
        if (document.getElementById('emote-oy-val')) document.getElementById('emote-oy-val').textContent = `${oyEl?.value || 0}%`;

        const base512 = await buildBaseEmoteCanvas512();
        if (!base512 || seq !== emotePreviewRenderSeq) return;

        const previewCanvas = document.getElementById('emote-preview-canvas');
        if (previewCanvas) {
            const pCtx = previewCanvas.getContext('2d');
            pCtx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
            const c224 = downsampleEmoteCanvas(base512, 224);
            pCtx.drawImage(c224, 0, 0);
        }

        // Update Live 28px Twitch Dark & Light Chat Previews
        const c28 = downsampleEmoteCanvas(base512, 28);
        const url28 = c28.toDataURL('image/png');
        ['emote-chat-dark-img', 'emote-chat-dark-img-2', 'emote-chat-light-img'].forEach(id => {
            const imgEl = document.getElementById(id);
            if (imgEl) imgEl.src = url28;
        });

        // Update live byte-size badges (112px, 56px, 28px)
        const fmtKb = (dataUrl) => `${((dataUrl.length * 0.75) / 1024).toFixed(1)}KB`;
        const c112 = downsampleEmoteCanvas(base512, 112);
        const c56 = downsampleEmoteCanvas(base512, 56);
        const s112 = document.getElementById('emote-size-112');
        const s56 = document.getElementById('emote-size-56');
        const s28 = document.getElementById('emote-size-28');
        if (s112) s112.textContent = fmtKb(c112.toDataURL('image/png'));
        if (s56) s56.textContent = fmtKb(c56.toDataURL('image/png'));
        if (s28) s28.textContent = fmtKb(url28);
    };

    window.toggleEmoteBgRemoval = async function() {
        emoteBgRemovalEnabled = !emoteBgRemovalEnabled;
        const btn = document.getElementById('emote-bg-remove-btn');
        if (btn) {
            btn.classList.toggle('bg-active', emoteBgRemovalEnabled);
            btn.innerHTML = emoteBgRemovalEnabled
                ? '<i class="fa-solid fa-check"></i> <span>Background Removed (AI)</span>'
                : '<i class="fa-solid fa-wand-magic-sparkles"></i> <span>Remove Background (AI)</span>';
        }
        await renderSelectedEmotePreview();
    };

    window.setEmoteOutlineColor = function(color) {
        emoteOutlineColor = color || 'none';
        document.querySelectorAll('.emote-outline-picker .outline-swatch').forEach(sw => {
            sw.classList.toggle('active', sw.dataset.outline === emoteOutlineColor);
        });
        renderSelectedEmotePreview();
    };

    window.exportSingleEmotePng = async function(size = 112) {
        const base512 = await buildBaseEmoteCanvas512();
        if (!base512 || !selectedEmoteCandidate) return;
        const resized = downsampleEmoteCanvas(base512, size);
        const dataUrl = resized.toDataURL('image/png');
        const blob = dataUrlToBlob(dataUrl);
        if (!blob) return;
        const arch = EMOTE_ARCHETYPES[selectedEmoteCandidate.archetype]?.short || 'emote';
        const tsTag = selectedEmoteCandidate.timeStr.replace(/:/g, '-');
        const fname = `twitch_${arch}_${tsTag}_${size}x${size}.png`;
        const objUrl = URL.createObjectURL(blob);
        triggerFileDownload(objUrl, fname, { revokeMs: 60000, showReadyBar: true });
        logToConsole(`[Emote Export] Saved ${fname} (${(blob.size / 1024).toFixed(1)} KB)`, 'success');
    };

    window.exportTwitchEmotePack = async function() {
        const base512 = await buildBaseEmoteCanvas512();
        if (!base512 || !selectedEmoteCandidate) return;
        const arch = EMOTE_ARCHETYPES[selectedEmoteCandidate.archetype]?.short || 'emote';
        const tsTag = selectedEmoteCandidate.timeStr.replace(/:/g, '-');
        for (const sz of [112, 56, 28]) {
            const resized = downsampleEmoteCanvas(base512, sz);
            const blob = dataUrlToBlob(resized.toDataURL('image/png'));
            if (blob) {
                const fname = `twitch_${arch}_${tsTag}_${sz}x${sz}.png`;
                const objUrl = URL.createObjectURL(blob);
                triggerFileDownload(objUrl, fname, { revokeMs: 60000, showReadyBar: sz === 112 });
                await new Promise(r => setTimeout(r, 220));
            }
        }
        logToConsole(`[Emote Pack] Exported Twitch 112x112, 56x56, and 28x28 transparent PNGs!`, 'success');
    };

    window.exportAnimatedEmote = async function(format = 'gif') {
        if (!selectedEmoteCandidate) return;
        const url = emoteSourceUrl || document.getElementById('emote-url')?.value.trim() || getPreferredActiveUrl();
        if (!url) return;
        const btnId = format === 'webp' ? 'btn-export-anim-webp' : 'btn-export-anim-gif';
        const btn = document.getElementById(btnId);
        const origHtml = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Rendering ${format.toUpperCase()}...`;
        }
        try {
            const cropInfo = getEffectiveEmoteCropBox(selectedEmoteCandidate);
            const size = format === 'webp' ? 256 : 112;
            const res = await fetch('/api/export-animated-emote', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    url,
                    timestampSec: selectedEmoteCandidate.timestampSec,
                    durationSec: 1.5,
                    format,
                    camRegion: emoteSourceCamRegion || 'full',
                    crop: cropInfo.norm,
                    size
                })
            });
            const data = await res.json();
            if (!data || !data.success || !data.dataUrl) {
                throw new Error(data?.error || 'Animated emote export failed');
            }
            const blob = dataUrlToBlob(data.dataUrl);
            const objUrl = URL.createObjectURL(blob);
            triggerFileDownload(objUrl, data.filename || `animated_emote.${format}`, { revokeMs: 60000, showReadyBar: true });
            logToConsole(`[Animated Emote] Exported ${data.filename} (${((data.byteLength || blob.size) / 1024).toFixed(1)} KB)!`, 'success');
        } catch (err) {
            logToConsole(`[Animated Emote Error] ${err.message}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = origHtml;
            }
        }
    };

    // Wire Interactive Timeline Pointer Drag, Hover Preview, Wheel Zoom & Minimap Pan
    (function initClipTimelineInteractions() {
        const track = document.getElementById('clip-timeline-track');
        const hStart = document.getElementById('clip-handle-start');
        const hEnd = document.getElementById('clip-handle-end');
        const selEl = document.getElementById('clip-timeline-selection');
        const hoverEl = document.getElementById('clip-timeline-hover');
        const tooltipEl = document.getElementById('clip-timeline-tooltip');
        const minimap = document.getElementById('clip-timeline-minimap');
        if (!track) return;

        const clientXToSeconds = (clientX) => {
            const rect = track.getBoundingClientRect();
            const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
            const span = Math.max(1, clipTimelineViewEnd - clipTimelineViewStart);
            return Math.round(clipTimelineViewStart + ratio * span);
        };

        const showTooltipAt = (clientX, sec, prefix = '') => {
            if (!tooltipEl) return;
            const rect = track.getBoundingClientRect();
            const pct = Math.min(96, Math.max(4, ((clientX - rect.left) / Math.max(1, rect.width)) * 100));
            tooltipEl.style.left = `${pct}%`;
            tooltipEl.textContent = prefix ? `${prefix} ${formatSecondsToHHMMSS(sec)}` : formatSecondsToHHMMSS(sec);
            tooltipEl.classList.add('visible');
        };

        const hideTooltip = () => {
            if (tooltipEl) tooltipEl.classList.remove('visible');
            if (hoverEl) hoverEl.style.opacity = '0';
        };

        const applyBoundUpdate = (newStartSec, newEndSec, seekTargetSec, forceSeek = false) => {
            const refs = getActiveTimelineRangeRefs();
            if (!refs.startEl || !refs.endEl) return;
            manualStartEditActive = true;
            if (playerBrowseSyncMode !== 'off') setPlayerBrowseSyncMode('off', { silent: true });
            refs.startEl.value = formatSecondsToHHMMSS(newStartSec);
            refs.endEl.value = formatSecondsToHHMMSS(newEndSec);
            if (refs.isTranscript) {
                updateTranscriptDurationDisplay();
            } else {
                updateSectionDurationDisplay();
                syncSectionTimesToTranscript();
            }
            updateGeneratedCommand();

            const now = Date.now();
            if (seekTargetSec !== null && (forceSeek || !clipTimelineDragState || (now - (clipTimelineDragState.lastSeekMs || 0)) >= 130)) {
                if (clipTimelineDragState) clipTimelineDragState.lastSeekMs = now;
                seekPlayerTo(seekTargetSec, false);
            }
        };

        const beginDrag = (mode, ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const refs = getActiveTimelineRangeRefs();
            const origStart = Math.max(0, Math.floor(parseTimestampToSeconds(refs.startEl?.value)));
            const origEnd = Math.max(origStart + 1, Math.floor(parseTimestampToSeconds(refs.endEl?.value)));
            const totalDur = Math.floor(getEffectiveTimelineDuration(origStart, origEnd));
            clipTimelineDragState = {
                mode,
                pointerId: ev.pointerId,
                startX: ev.clientX,
                origStart,
                origEnd,
                totalDur,
                lastSeekMs: 0,
                lastTargetSec: null
            };
            if (mode === 'start' && hStart) hStart.classList.add('dragging');
            if (mode === 'end' && hEnd) hEnd.classList.add('dragging');
            try { track.setPointerCapture(ev.pointerId); } catch (e) {}
            if (mode === 'seek') {
                const sec = clientXToSeconds(ev.clientX);
                seekPlayerTo(sec, false);
                showTooltipAt(ev.clientX, sec);
            }
        };

        if (hStart) hStart.addEventListener('pointerdown', ev => beginDrag('start', ev));
        if (hEnd) hEnd.addEventListener('pointerdown', ev => beginDrag('end', ev));
        if (selEl) selEl.addEventListener('pointerdown', ev => beginDrag('window', ev));
        track.addEventListener('pointerdown', ev => {
            if (ev.target.closest('.clip-handle') || ev.target.closest('.tl-bookmark-span')) return;
            beginDrag('seek', ev);
        });

        track.addEventListener('pointermove', ev => {
            const rect = track.getBoundingClientRect();
            const secAtCursor = clientXToSeconds(ev.clientX);

            if (!clipTimelineDragState) {
                if (hoverEl) {
                    const pct = Math.min(100, Math.max(0, ((ev.clientX - rect.left) / Math.max(1, rect.width)) * 100));
                    hoverEl.style.left = `${pct}%`;
                    hoverEl.style.opacity = '1';
                }
                showTooltipAt(ev.clientX, secAtCursor);
                return;
            }

            const st = clipTimelineDragState;
            if (st.mode === 'start') {
                const nextStart = Math.max(0, Math.min(st.origEnd - 1, secAtCursor));
                st.lastTargetSec = nextStart;
                showTooltipAt(ev.clientX, nextStart, 'IN');
                applyBoundUpdate(nextStart, st.origEnd, nextStart, false);
            } else if (st.mode === 'end') {
                const nextEnd = Math.min(st.totalDur, Math.max(st.origStart + 1, secAtCursor));
                st.lastTargetSec = nextEnd;
                showTooltipAt(ev.clientX, nextEnd, 'OUT');
                applyBoundUpdate(st.origStart, nextEnd, nextEnd, false);
            } else if (st.mode === 'window') {
                const span = Math.max(1, clipTimelineViewEnd - clipTimelineViewStart);
                const dxSec = Math.round(((ev.clientX - st.startX) / Math.max(1, rect.width)) * span);
                const clipLen = st.origEnd - st.origStart;
                const nextStart = Math.max(0, Math.min(Math.max(0, st.totalDur - clipLen), st.origStart + dxSec));
                const nextEnd = nextStart + clipLen;
                st.lastTargetSec = nextStart;
                showTooltipAt(ev.clientX, nextStart, `${formatSecondsToHHMMSS(nextStart)}→${formatSecondsToHHMMSS(nextEnd)} ·`);
                if (tooltipEl) tooltipEl.textContent = `${formatSecondsToHHMMSS(nextStart)} → ${formatSecondsToHHMMSS(nextEnd)}`;
                applyBoundUpdate(nextStart, nextEnd, nextStart, false);
            } else if (st.mode === 'seek') {
                st.lastTargetSec = secAtCursor;
                showTooltipAt(ev.clientX, secAtCursor);
                const now = Date.now();
                if (now - st.lastSeekMs >= 100) {
                    st.lastSeekMs = now;
                    seekPlayerTo(secAtCursor, false);
                }
            }
        });

        const endDrag = (ev) => {
            if (!clipTimelineDragState) return;
            const st = clipTimelineDragState;
            if (hStart) hStart.classList.remove('dragging');
            if (hEnd) hEnd.classList.remove('dragging');
            if (st.lastTargetSec !== null) {
                seekPlayerTo(st.lastTargetSec, false);
            }
            clipTimelineDragState = null;
            try { track.releasePointerCapture(ev.pointerId); } catch (e) {}
            hideTooltip();
            renderClipTimeline();
        };

        track.addEventListener('pointerup', endDrag);
        track.addEventListener('pointercancel', endDrag);
        track.addEventListener('pointerleave', () => {
            if (!clipTimelineDragState) hideTooltip();
        });

        // Mouse-wheel zoom centered on cursor position
        track.addEventListener('wheel', (ev) => {
            const refs = getActiveTimelineRangeRefs();
            const startSec = parseTimestampToSeconds(refs.startEl?.value);
            const endSec = parseTimestampToSeconds(refs.endEl?.value);
            const totalDur = getEffectiveTimelineDuration(startSec, endSec);
            if (totalDur <= 20) return;
            ev.preventDefault();
            const curSpan = Math.max(15, clipTimelineViewEnd - clipTimelineViewStart);
            const cursorSec = clientXToSeconds(ev.clientX);
            const factor = ev.deltaY < 0 ? 0.65 : 1.5;
            const nextSpan = Math.round(curSpan * factor);
            if (nextSpan >= totalDur * 0.96) {
                setClipTimelineZoom('full');
            } else {
                const clampedSpan = Math.max(15, Math.min(totalDur, nextSpan));
                const rect = track.getBoundingClientRect();
                const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / Math.max(1, rect.width)));
                clipTimelineZoom = clampedSpan;
                clipTimelineViewStart = Math.max(0, Math.min(totalDur - clampedSpan, cursorSec - ratio * clampedSpan));
                document.querySelectorAll('#clip-timeline-zoom-group .tl-zoom-btn').forEach(b => b.classList.remove('active'));
                renderClipTimeline();
            }
        }, { passive: false });

        // Minimap click / drag panning
        if (minimap) {
            let mmDragging = false;
            const panFromMinimap = (clientX) => {
                const rect = minimap.getBoundingClientRect();
                const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
                const refs = getActiveTimelineRangeRefs();
                const totalDur = getEffectiveTimelineDuration(
                    parseTimestampToSeconds(refs.startEl?.value),
                    parseTimestampToSeconds(refs.endEl?.value)
                );
                const curSpan = Math.max(15, clipTimelineViewEnd - clipTimelineViewStart);
                clipTimelineZoom = curSpan;
                clipTimelineViewStart = Math.max(0, Math.min(totalDur - curSpan, ratio * totalDur - curSpan / 2));
                renderClipTimeline();
            };
            minimap.addEventListener('pointerdown', ev => {
                ev.preventDefault();
                mmDragging = true;
                try { minimap.setPointerCapture(ev.pointerId); } catch (e) {}
                panFromMinimap(ev.clientX);
            });
            minimap.addEventListener('pointermove', ev => {
                if (!mmDragging) return;
                panFromMinimap(ev.clientX);
            });
            minimap.addEventListener('pointerup', ev => {
                mmDragging = false;
                try { minimap.releasePointerCapture(ev.pointerId); } catch (e) {}
            });
        }
    })();

    // Side-by-Side Exact Start & End Frame Inspector
    window.inspectClipEndpointFrames = async function() {
        const refs = getActiveTimelineRangeRefs();
        const url = refs.urlEl?.value.trim() || getPreferredActiveUrl();
        if (!url) {
            logToConsole('[Frame Inspector] Load or paste a video URL first.', 'error');
            return;
        }
        const startStr = (refs.startEl?.value || '00:00:00').trim();
        const endStr = (refs.endEl?.value || '00:01:00').trim();
        const card = document.getElementById('endpoint-frames-card');
        const startTimeEl = document.getElementById('endpoint-start-time');
        const endTimeEl = document.getElementById('endpoint-end-time');
        const startWrap = document.getElementById('endpoint-start-wrap');
        const endWrap = document.getElementById('endpoint-end-wrap');
        if (!card || !startWrap || !endWrap) return;

        card.classList.remove('hidden');
        if (startTimeEl) startTimeEl.textContent = startStr;
        if (endTimeEl) endTimeEl.textContent = endStr;
        startWrap.innerHTML = `<div class="endpoint-frame-placeholder"><i class="fa-solid fa-spinner fa-spin"></i> Grabbing IN frame (${escapeHtml(startStr)})...</div>`;
        endWrap.innerHTML = `<div class="endpoint-frame-placeholder"><i class="fa-solid fa-spinner fa-spin"></i> Grabbing OUT frame (${escapeHtml(endStr)})...</div>`;

        const fetchOne = async (ts, wrapEl, label) => {
            try {
                const res = await fetch('/api/fetch-thumbnail', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url, timestamp: ts, format: 'jpg' })
                });
                const data = await res.json();
                if (data && data.success && data.thumbnailUrl) {
                    wrapEl.innerHTML = `<img src="${escapeAttr(data.thumbnailUrl)}" alt="${label} frame at ${escapeAttr(ts)}">`;
                } else {
                    wrapEl.innerHTML = `<div class="endpoint-frame-placeholder">${escapeHtml(data?.error || 'Frame unavailable for this stream')}</div>`;
                }
            } catch (e) {
                wrapEl.innerHTML = `<div class="endpoint-frame-placeholder">Could not load frame</div>`;
            }
        };

        await Promise.all([
            fetchOne(startStr, startWrap, 'Start'),
            fetchOne(endStr, endWrap, 'End')
        ]);
    };

    // Global NLE Keyboard Shortcuts when Media Player is Open (ignored when typing in inputs)
    document.addEventListener('keydown', (ev) => {
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
        const tag = (document.activeElement?.tagName || '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
        if (!mediaPlayerCard || mediaPlayerCard.classList.contains('hidden') || activePlayerType === 'none') return;

        const key = ev.key;
        if (key === 'i' || key === 'I') {
            ev.preventDefault();
            markActiveTimelinePoint('start');
        } else if (key === 'o' || key === 'O') {
            ev.preventDefault();
            markActiveTimelinePoint('end');
        } else if (key === '[') {
            ev.preventDefault();
            jumpToClipMarker('start');
        } else if (key === ']') {
            ev.preventDefault();
            auditionClipEnd();
        } else if (key === 'p' || key === 'P') {
            ev.preventDefault();
            const refs = getActiveTimelineRangeRefs();
            toggleClipPreviewLoop(refs.isTranscript ? 'transcript' : 'section');
        } else if (key === ' ') {
            ev.preventDefault();
            toggleActivePlayerPlayPause();
        } else if (key === 'ArrowLeft') {
            ev.preventDefault();
            stepActivePlayer(ev.shiftKey ? -1 : -5);
        } else if (key === 'ArrowRight') {
            ev.preventDefault();
            stepActivePlayer(ev.shiftKey ? 1 : 5);
        }
    });

    window.toggleClipPreviewLoop = async function(source = 'section') {
        if (clipPreviewLoopTimer) {
            stopClipPreviewLoop(true);
            logToConsole('[Clip Preview] Stopped preview loop.', 'info');
            return;
        }

        const isTranscript = source === 'transcript';
        const urlId = isTranscript ? 'tags-url' : 'section-url';
        const startId = isTranscript ? 'transcript-start' : 'section-start';
        const endId = isTranscript ? 'transcript-end' : 'section-end';
        const btnId = isTranscript ? 'btn-preview-transcript-loop' : 'btn-preview-clip-loop';

        const url = document.getElementById(urlId)?.value.trim() || getPreferredActiveUrl();
        if (!url) {
            logToConsole('[Clip Preview] Paste a video link first to preview the clip.', 'error');
            return;
        }

        const startSec = parseTimestampToSeconds(document.getElementById(startId)?.value);
        const endSec = parseTimestampToSeconds(document.getElementById(endId)?.value);
        if (endSec <= startSec) {
            logToConsole('[Clip Preview] End time must be greater than Start time.', 'error');
            return;
        }

        if (activePlayerType === 'none' || !mediaPlayerCard || mediaPlayerCard.classList.contains('hidden')) {
            await embedVideoPlayer(url, 'auto');
            await new Promise(r => setTimeout(r, 700));
        }

        if (!seekAndPlayPlayer(startSec)) {
            logToConsole('[Clip Preview] Player is still loading or iframe does not support direct seeking. Try pressing play in the player first.', 'system');
            return;
        }

        const btn = document.getElementById(btnId);
        if (btn) {
            btn.classList.add('btn-preview-active');
            btn.innerHTML = `<i class="fa-solid fa-stop" style="color: #ef4444;"></i> Stop Preview`;
        }

        const startStr = formatSecondsToHHMMSS(startSec);
        const endStr = formatSecondsToHHMMSS(endSec);
        logToConsole(`[Clip Preview] Looping ${startStr} → ${endStr} in player...`, 'success');

        clipPreviewLoopTimer = setInterval(() => {
            const curStart = parseTimestampToSeconds(document.getElementById(startId)?.value);
            const curEnd = parseTimestampToSeconds(document.getElementById(endId)?.value);
            const curPos = getPlayerCurrentTime();
            if (curEnd > curStart && curPos >= curEnd) {
                seekAndPlayPlayer(curStart);
            }
        }, 250);
    };

    // Auto-Sync Start or End Time when browsing / scrubbing the embedded player (Manual default so pinned markers never get overwritten!)
    let playerBrowseSyncMode = 'off'; // 'start' | 'end' | 'off'
    let lastTickerPlayerSec = 0;
    let lastAppliedAutoStartSec = -1;
    let manualStartEditActive = false;
    let suppressAutoSyncUntil = 0;

    window.setPlayerBrowseSyncMode = function(mode, { silent = false } = {}) {
        playerBrowseSyncMode = ['start', 'end', 'off'].includes(mode) ? mode : 'off';
        document.querySelectorAll('#player-autosync-group .player-sync-pill').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.sync === playerBrowseSyncMode);
        });
        manualStartEditActive = false;
        lastAppliedAutoStartSec = -1;

        // If user switches to Auto Start or Auto End while paused at a valid player spot, apply immediately when sensible
        if (!silent && playerBrowseSyncMode !== 'off') {
            const curSec = Math.floor(getPlayerCurrentTime() || 0);
            if (curSec > 0) {
                if (playerBrowseSyncMode === 'end') {
                    const startInput = activeTabId === 'tab-yt-tags' ? transcriptStartInput : sectionStartInput;
                    const curStartSec = startInput ? Math.floor(parseTimestampToSeconds(startInput.value)) : 0;
                    if (curSec > curStartSec) {
                        syncStartTimeFromPlayer(curSec, { isExplicitSeek: true });
                    }
                } else {
                    syncStartTimeFromPlayer(curSec, { isExplicitSeek: true });
                }
            }
        }
    };

    function syncStartTimeFromPlayer(rawSec, { isExplicitSeek = false } = {}) {
        if (playerBrowseSyncMode === 'off') return;
        if (clipPreviewLoopTimer) return;
        if (Date.now() < suppressAutoSyncUntil) return;

        const sec = Math.floor(Number(rawSec) || 0);
        if (sec <= 0) return;

        // If user manually typed a start/end time, pause passive playback syncing until they scrub/seek again
        if (isExplicitSeek) {
            manualStartEditActive = false;
        } else if (manualStartEditActive) {
            return;
        }

        const activeElId = document.activeElement?.id || '';
        if (['transcript-start', 'transcript-end', 'section-start', 'section-end', 'thumb-timestamp'].includes(activeElId)) {
            return;
        }

        if (!isExplicitSeek && sec === lastAppliedAutoStartSec) return;
        lastAppliedAutoStartSec = sec;
        const formatted = formatSecondsToHHMMSS(sec);

        if (activeTabId === 'tab-yt-tags' && transcriptStartInput && transcriptEndInput) {
            const mode = document.querySelector('input[name="analysis-mode"]:checked')?.value || 'tags';
            if (mode !== 'transcript') return;

            if (playerBrowseSyncMode === 'end') {
                transcriptEndInput.value = formatted;
                document.querySelectorAll('.transcript-preset-pill').forEach(p => p.classList.remove('active'));
            } else {
                const prevStartStr = transcriptStartInput.value.trim();
                const prevEndStr = transcriptEndInput.value.trim();
                const prevEndLow = prevEndStr.toLowerCase();

                // Preserve the user's chosen duration window (e.g. 30s, 1m, 2m) or default to 60s when sliding End Time
                let windowSec = 60;
                if (prevEndStr && prevEndLow !== 'full') {
                    const prevS = parseTimestampToSeconds(prevStartStr || '00:00:00');
                    const prevE = parseTimestampToSeconds(prevEndStr);
                    if (prevE > prevS) windowSec = prevE - prevS;
                }

                transcriptStartInput.value = formatted;
                if (prevEndLow !== 'full') {
                    const curEndSec = prevEndStr ? parseTimestampToSeconds(prevEndStr) : 0;
                    if (!prevEndStr || curEndSec <= sec || isExplicitSeek) {
                        transcriptEndInput.value = formatSecondsToHHMMSS(sec + windowSec);
                    }
                }
            }
            updateTranscriptDurationDisplay();
            updateGeneratedCommand();
        } else if (activeTabId === 'tab-section-clipper' && sectionStartInput && sectionEndInput) {
            if (playerBrowseSyncMode === 'end') {
                sectionEndInput.value = formatted;
            } else {
                const prevStartStr = sectionStartInput.value.trim();
                const prevEndStr = sectionEndInput.value.trim();
                let windowSec = 60;
                if (prevEndStr) {
                    const prevS = parseTimestampToSeconds(prevStartStr || '00:00:00');
                    const prevE = parseTimestampToSeconds(prevEndStr);
                    if (prevE > prevS) windowSec = prevE - prevS;
                }
                sectionStartInput.value = formatted;
                const curEndSec = prevEndStr ? parseTimestampToSeconds(prevEndStr) : 0;
                if (!prevEndStr || curEndSec <= sec) {
                    sectionEndInput.value = formatSecondsToHHMMSS(sec + windowSec);
                }
            }
            updateSectionDurationDisplay();
            syncSectionTimesToTranscript();
            updateGeneratedCommand();
        } else if (activeTabId === 'tab-yt-thumbnail') {
            const thumbTsInput = document.getElementById('thumb-timestamp');
            if (thumbTsInput && thumbTsInput.value !== formatted) {
                thumbTsInput.value = formatted;
                updateActionBtnForTab();
                updateGeneratedCommand();
            }
        }
    }

    // Live Player Position & Playhead Ticker (smooth 200ms updates for YouTube/Twitch/HTML5)
    let lastKnownDurationRendered = 0;
    setInterval(() => {
        const liveTimeElem = document.getElementById('player-live-time-display');
        if (!liveTimeElem) return;
        if (activePlayerType === 'none' || (mediaPlayerCard && mediaPlayerCard.classList.contains('hidden'))) {
            lastTickerPlayerSec = 0;
            lastAppliedAutoStartSec = -1;
            lastKnownDurationRendered = 0;
            return;
        }

        const dur = Math.floor(getPlayerDuration());
        if (dur > 0 && dur !== lastKnownDurationRendered) {
            lastKnownDurationRendered = dur;
            knownMediaDuration = dur;
            updateSectionDurationDisplay();
            renderClipTimeline();
        }

        const sec = getPlayerCurrentTime();
        const html5Video = document.getElementById('direct-html5-player');
        if (sec > 0 || ytPlayerInstance || twitchPlayerInstance || html5Video) {
            liveTimeElem.textContent = formatSecondsToHHMMSS(sec);
            updateClipTimelinePlayheadOnly(sec);
            if (sec > 0) {
                const jumped = Math.abs(sec - lastTickerPlayerSec) >= 2.0;
                syncStartTimeFromPlayer(sec, { isExplicitSeek: jumped });
            }
            lastTickerPlayerSec = sec;
        }
    }, 200);

    window.markCurrentTimestamp = function(targetType = 'start') {
        const html5Video = document.getElementById('direct-html5-player');
        const currentSec = getPlayerCurrentTime();
        if (currentSec <= 0 && activePlayerType === 'none' && !html5Video) {
            logToConsole('[Timestamp] Play or scrub the video in the embedded player above to capture exact timestamps.', 'system');
            return;
        }

        const formattedTime = formatSecondsToHHMMSS(currentSec);
        const targetInputId = targetType === 'start' ? 'section-start' : 'section-end';
        const targetElem = document.getElementById(targetInputId);

        if (targetElem) {
            manualStartEditActive = true;
            if (playerBrowseSyncMode !== 'off') setPlayerBrowseSyncMode('off', { silent: true });
            targetElem.value = formattedTime;
            // If setting Start past End, auto-push End forward by 60s (clamped to VOD duration) so selection stays valid
            if (targetType === 'start' && sectionEndInput) {
                const endSec = parseTimestampToSeconds(sectionEndInput.value);
                if (endSec <= currentSec) {
                    const totalDur = getPlayerDuration();
                    const nextEnd = totalDur > 0 ? Math.min(Math.floor(totalDur), Math.floor(currentSec) + 60) : Math.floor(currentSec) + 60;
                    sectionEndInput.value = formatSecondsToHHMMSS(nextEnd);
                }
            }
            targetElem.dispatchEvent(new Event('input'));
            logToConsole(`[Timestamp Marked] Pinned ${targetType === 'start' ? 'IN (Start)' : 'OUT (End)'} marker at: ${formattedTime} (${Math.floor(currentSec)}s)`, 'success');
            updateGeneratedCommand();
            renderClipTimeline();
        }
    };

    window.markTranscriptTimestamp = function(targetType = 'start') {
        const html5Video = document.getElementById('direct-html5-player');
        const currentSec = getPlayerCurrentTime();
        if (currentSec <= 0 && activePlayerType === 'none' && !html5Video) {
            logToConsole('[Timestamp] Play or scrub the video in the embedded player above to capture exact timestamps.', 'system');
            return;
        }

        const formattedTime = formatSecondsToHHMMSS(currentSec);
        const targetInputId = targetType === 'start' ? 'transcript-start' : 'transcript-end';
        const targetElem = document.getElementById(targetInputId);

        if (targetElem) {
            manualStartEditActive = true;
            if (playerBrowseSyncMode !== 'off') setPlayerBrowseSyncMode('off', { silent: true });
            targetElem.value = formattedTime;
            targetElem.dispatchEvent(new Event('input'));
            logToConsole(`[Transcript Timestamp] Set ${targetType.toUpperCase()} time to player position: ${formattedTime} (${Math.floor(currentSec)}s)`, 'success');
            updateGeneratedCommand();
            renderClipTimeline();
        }
    };

    // --- High-Resolution Frame Thumbnail Capture from Player ---
    let lastCapturedThumbData = null;
    let inFlightThumbCapture = null; // { key, promise } to prevent duplicate parallel frame requests

    function renderCapturedThumbPreview(thumbUrl, filename, capturedTime, isFrame = true, meta = {}, activeUrl = '') {
        const displayTime = capturedTime || '00:00:00';
        const isCover = !isFrame || displayTime === '00:00:00';
        const outFormat = meta.ext || (document.getElementById('thumb-format')?.value === 'png' ? 'png' : 'jpg');
        const resolvedUrl = activeUrl || getPreferredActiveUrl() || '';
        lastCapturedThumbData = {
            success: true,
            thumbnailUrl: thumbUrl,
            downloadUrl: thumbUrl,
            isFrame: !isCover,
            source: meta.source || (isCover ? 'cover' : 'direct-stream'),
            qualityLabel: meta.qualityLabel || '',
            ext: outFormat,
            timestamp: displayTime,
            requestedTimestamp: meta.requestedTimestamp || (isCover ? '' : displayTime),
            filename: filename || (isCover ? 'default_cover_1080p.jpg' : `thumbnail_${displayTime.replace(/:/g, '-')}.${outFormat}`)
        };

        const card = document.getElementById('captured-thumbnail-card');
        const img = document.getElementById('captured-thumb-img');
        const label = document.getElementById('captured-thumb-time-label');
        const overlay = document.getElementById('captured-thumb-timestamp-overlay');
        const bannerText = document.getElementById('captured-thumb-banner-text');

        const applyYtImgFallback = (imgEl) => {
            applyYouTubeCoverFallback(imgEl, extractYtId(resolvedUrl), (nextSrc) => {
                if (lastCapturedThumbData && isCover) {
                    lastCapturedThumbData.thumbnailUrl = nextSrc;
                    lastCapturedThumbData.downloadUrl = nextSrc;
                }
            });
        };

        if (img) {
            applyYtImgFallback(img);
            img.src = thumbUrl;
        }
        if (label) label.textContent = isCover ? `Default Cover (${meta.qualityLabel || 'HD'})` : `Frame at ${displayTime}`;
        if (overlay) overlay.textContent = isCover ? (meta.qualityLabel || 'HD Cover') : displayTime;
        if (bannerText) {
            if (isCover) {
                const snapBtnHtml = meta.botBlocked
                    ? `<div class="bot-fallback-snap-row"><button type="button" class="btn btn-sm btn-region-snap" onclick="captureFrameViaBrowserRegion(lastCapturedThumbData?.requestedTimestamp || null)"><i class="fa-solid fa-crosshairs"></i> Capture Direct from Player (No Cookies)</button></div>`
                    : '';
                bannerText.innerHTML = meta.errorNotice
                    ? `⚠️ ${escapeHtml(meta.errorNotice)}${snapBtnHtml}`
                    : `✨ <strong>Official Cover (${escapeHtml(meta.qualityLabel || '1080p Full HD')})</strong> loaded directly from video CDN in maximum quality.`;
            } else if (meta.source === 'browser-region' || meta.source === 'browser-canvas') {
                bannerText.innerHTML = `🎯 <strong>${escapeHtml(meta.qualityLabel || 'Browser Live Snap (No Cookies)')}</strong> captured directly from your player at <strong>${escapeHtml(displayTime)}</strong>.`;
            } else if (meta.source === 'direct-stream' || meta.source === 'innertube-direct') {
                bannerText.innerHTML = `✨ <strong>Direct Video Stream Frame (${escapeHtml(meta.qualityLabel || outFormat.toUpperCase())})</strong> extracted at <strong>${escapeHtml(displayTime)}</strong>.`;
            } else {
                bannerText.innerHTML = `⚡ <strong>${escapeHtml(meta.qualityLabel || 'Timeline Storyboard Upscaled to 1080p')}</strong> extracted at <strong>${escapeHtml(displayTime)}</strong>.`;
            }
        }
        if (card) {
            card.classList.remove('hidden');
            card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }

        // Also populate the Thumbnail Grabber tab view
        const thumbInput = document.getElementById('thumb-url');
        const thumbTimeInput = document.getElementById('thumb-timestamp');
        if (thumbInput && !thumbInput.value.trim() && resolvedUrl) thumbInput.value = resolvedUrl;
        if (thumbTimeInput) {
            if (isCover) thumbTimeInput.value = '';
            else if (/^\d/.test(displayTime)) thumbTimeInput.value = displayTime;
        }
        updateActionBtnForTab();
        const thumbImg = document.getElementById('thumb-preview-img');
        if (thumbImg) {
            applyYtImgFallback(thumbImg);
            thumbImg.src = thumbUrl;
        }
        const thumbCap = document.getElementById('thumb-preview-caption');
        if (thumbCap) {
            thumbCap.textContent = isCover ? `Official Cover (${meta.qualityLabel || '1080p HD'})` : `Frame at ${displayTime} — ready to download`;
        }
        const thumbCard = document.getElementById('thumbnail-preview-card');
        if (thumbCard) thumbCard.classList.remove('hidden');
    }

    function parseSimpleTimestampToSec(raw) {
        if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw);
        const s = String(raw || '').trim();
        if (!s) return 0;
        if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, parseFloat(s));
        const parts = s.split(':').map(Number);
        if (parts.some(n => !Number.isFinite(n))) return 0;
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        return 0;
    }

    window.captureFrameViaBrowserRegion = async function(requestedTime = null) {
        const activeUrl = getPreferredActiveUrl();
        const chosenFormat = document.getElementById('thumb-format')?.value === 'png' ? 'png' : 'jpg';
        const outMime = chosenFormat === 'png' ? 'image/png' : 'image/jpeg';
        const titleVal = document.getElementById('thumb-title')?.value.trim() || document.getElementById('section-title')?.value.trim() || '';
        const ytId = extractYtId(activeUrl);
        const cleanTitle = sanitizeFilename(titleVal) || ytId || 'player';

        const playerCard = document.getElementById('media-player-card');
        const container = document.getElementById('player-iframe-container');
        if (!container || !playerCard || playerCard.classList.contains('hidden')) {
            if (activeUrl && typeof updateMediaPlayer === 'function') {
                await updateMediaPlayer(activeUrl);
                await new Promise(r => setTimeout(r, 700));
            }
        }
        if (!container || container.getBoundingClientRect().width < 40 || container.getBoundingClientRect().height < 40) {
            logToConsole('[Live Snap] Open a video in the embedded player first, pause at your target frame, then click Live Snap.', 'warning');
            return null;
        }

        // Determine target timestamp BEFORE the browser Share dialog opens (so time doesn't drift while clicking Share)
        const requestedSec = requestedTime ? parseSimpleTimestampToSec(requestedTime) : 0;
        const initialPlayerSec = getPlayerCurrentTime();
        const targetSec = requestedSec > 0 ? requestedSec : initialPlayerSec;

        const btn = document.getElementById('btn-player-region-capture');
        const origHtml = btn ? btn.innerHTML : '';
        const setBtnStatus = (text) => {
            if (btn) {
                btn.disabled = true;
                btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> <span>${text}</span>`;
            }
        };
        setBtnStatus('Capturing...');

        try {
            // Fast path A: Direct HTML5 <video> element (zero browser prompt, 0% player UI when CORS permits)
            const directVideo = container.querySelector('video');
            if (directVideo && directVideo.videoWidth > 0 && directVideo.videoHeight > 0 && directVideo.readyState >= 2) {
                try {
                    if (requestedSec > 0 && Math.abs(requestedSec - directVideo.currentTime) > 1.2) {
                        directVideo.currentTime = requestedSec;
                        await new Promise(r => setTimeout(r, 450));
                    }
                    const exactSec = directVideo.currentTime || targetSec;
                    const exactTimeStr = exactSec > 0 ? formatSecondsToHHMMSS(exactSec) : (requestedTime || '00:00:00');
                    const exactFilename = `${cleanTitle}_snap_${exactTimeStr.replace(/:/g, '-')}.${chosenFormat}`;
                    const c = document.createElement('canvas');
                    c.width = directVideo.videoWidth;
                    c.height = directVideo.videoHeight;
                    const ctx = c.getContext('2d');
                    ctx.drawImage(directVideo, 0, 0, c.width, c.height);
                    const dataUrl = c.toDataURL(outMime, 0.95);
                    if (dataUrl && dataUrl.length > 2000) {
                        renderCapturedThumbPreview(dataUrl, exactFilename, exactTimeStr, true, {
                            source: 'browser-canvas',
                            qualityLabel: `Direct Player Canvas (${c.width}x${c.height} · No Cookies)`,
                            ext: chosenFormat
                        }, activeUrl);
                        logToConsole(`[Live Snap] Captured native ${c.width}x${c.height} frame directly from HTML5 player at ${exactTimeStr}!`, 'success');
                        return lastCapturedThumbData;
                    }
                } catch (corsErr) {
                    // Cross-origin video tainted canvas — fall through to Region Capture
                }
            }

            // Fast path B: Browser Region Capture API (CropTarget.fromElement + YouTube UI auto-hide + cursor shield)
            if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
                logToConsole('[Live Snap] Browser tab capture is not supported on this device/browser (use desktop Chrome, Edge, or Brave).', 'warning');
                return null;
            }

            // Ensure player is cleanly visible in viewport before cropping
            container.scrollIntoView({ behavior: 'instant', block: 'center' });
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

            logToConsole('[Live Snap] Select "This Tab" and click Share — player UI & cursor will auto-hide for a clean HD frame...', 'info');
            const stream = await navigator.mediaDevices.getDisplayMedia({
                video: { displaySurface: 'browser', frameRate: { ideal: 30, max: 30 }, cursor: 'never' },
                audio: false,
                preferCurrentTab: true,
                selfBrowserSurface: 'include',
                surfaceSwitching: 'exclude'
            });

            const [track] = stream.getVideoTracks();
            let usedRegionCrop = false;
            let shieldEl = null;
            let iframeEl = null;
            let prevIframePointerEvents = '';
            let ytRestoreState = null;

            try {
                if (track && typeof window.CropTarget !== 'undefined' && typeof window.CropTarget.fromElement === 'function' && typeof track.cropTo === 'function') {
                    try {
                        const cropTarget = await window.CropTarget.fromElement(container);
                        await track.cropTo(cropTarget);
                        usedRegionCrop = true;
                    } catch (cropErr) {
                        console.warn('[Live Snap] CropTarget unavailable for chosen surface, using viewport bounds crop:', cropErr.message);
                    }
                }

                const capVideo = document.createElement('video');
                capVideo.muted = true;
                capVideo.playsInline = true;
                capVideo.srcObject = stream;

                await new Promise((resolve, reject) => {
                    const timeoutId = setTimeout(() => reject(new Error('Capture video stream timed out')), 5000);
                    capVideo.onloadedmetadata = () => {
                        clearTimeout(timeoutId);
                        capVideo.play().then(resolve).catch(resolve);
                    };
                    capVideo.onerror = () => {
                        clearTimeout(timeoutId);
                        reject(new Error('Failed to decode captured frame'));
                    };
                });

                // Place transparent hover-blocking shield over the player & hide cursor so mouse hover never keeps UI visible
                document.documentElement.classList.add('live-snap-cursor-hidden');
                iframeEl = container.querySelector('iframe');
                if (iframeEl) {
                    prevIframePointerEvents = iframeEl.style.pointerEvents || '';
                    iframeEl.style.pointerEvents = 'none';
                }
                shieldEl = document.createElement('div');
                shieldEl.className = 'player-capture-shield';
                container.appendChild(shieldEl);

                // Clean UI auto-hide for YouTube IFrame:
                // YouTube hides top title, center pause icon, seekbar & "More videos" shelf after ~3.5s of untouched unhovered playback.
                // Using 0.25x playback speed from (targetSec - 1.0s) lets all UI fade out completely while landing right on targetSec!
                if (activePlayerType === 'youtube' && ytPlayerInstance && typeof ytPlayerInstance.playVideo === 'function') {
                    const origState = typeof ytPlayerInstance.getPlayerState === 'function' ? ytPlayerInstance.getPlayerState() : 2;
                    const origVol = typeof ytPlayerInstance.getVolume === 'function' ? ytPlayerInstance.getVolume() : 100;
                    const origMuted = typeof ytPlayerInstance.isMuted === 'function' ? ytPlayerInstance.isMuted() : false;
                    const origRate = typeof ytPlayerInstance.getPlaybackRate === 'function' ? ytPlayerInstance.getPlaybackRate() : 1;
                    ytRestoreState = { origState, origVol, origMuted, origRate, targetSec };

                    const preRollSec = Math.max(0, targetSec - 1.05);
                    try {
                        // Use setVolume(0) instead of mute() when unmuted so YouTube doesn't pop up a "Tap to unmute" pill
                        if (!origMuted && typeof ytPlayerInstance.setVolume === 'function') {
                            ytPlayerInstance.setVolume(0);
                        }
                        if (typeof ytPlayerInstance.setPlaybackRate === 'function') {
                            ytPlayerInstance.setPlaybackRate(0.25);
                        }
                        if (typeof ytPlayerInstance.seekTo === 'function') {
                            ytPlayerInstance.seekTo(preRollSec, true);
                        }
                        ytPlayerInstance.playVideo();
                    } catch (e) {}

                    // Wait up to 4.5s for playback to actually start (not buffering/paused)
                    setBtnStatus('Pre-rolling clean frame...');
                    const playWaitStart = Date.now();
                    let triedMutedFallback = false;
                    let startPlayTime = getPlayerCurrentTime();
                    while (Date.now() - playWaitStart < 4500) {
                        const st = typeof ytPlayerInstance.getPlayerState === 'function' ? ytPlayerInstance.getPlayerState() : -1;
                        const nowT = getPlayerCurrentTime();
                        if (st === 1 && (nowT !== startPlayTime || Date.now() - playWaitStart > 800)) {
                            break;
                        }
                        if (!triedMutedFallback && Date.now() - playWaitStart > 1400 && st !== 1) {
                            triedMutedFallback = true;
                            try {
                                if (typeof ytPlayerInstance.mute === 'function') ytPlayerInstance.mute();
                                ytPlayerInstance.playVideo();
                            } catch (e) {}
                        }
                        await new Promise(r => setTimeout(r, 150));
                    }

                    // Keep player completely untouched & unhovered for ~4.2s so YouTube's .ytp-autohide fades ALL controls & title out
                    const hideWaitMs = 4200;
                    const hideStart = Date.now();
                    while (Date.now() - hideStart < hideWaitMs) {
                        const remSec = Math.max(1, Math.ceil((hideWaitMs - (Date.now() - hideStart)) / 1000));
                        setBtnStatus(`Hiding UI (${remSec}s)...`);
                        await new Promise(r => setTimeout(r, 200));
                    }
                } else {
                    // Twitch / Kick iframe: give hover overlays ~2.4s to auto-fade while cursor is hidden
                    setBtnStatus('Hiding UI...');
                    await new Promise(r => setTimeout(r, 2400));
                }

                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

                const snappedSec = getPlayerCurrentTime() || targetSec;
                const timeStr = snappedSec > 0 ? formatSecondsToHHMMSS(snappedSec) : (requestedTime || '00:00:00');
                const filename = `${cleanTitle}_snap_${timeStr.replace(/:/g, '-')}.${chosenFormat}`;

                const vw = capVideo.videoWidth;
                const vh = capVideo.videoHeight;
                if (!vw || !vh) throw new Error('Captured video dimensions were empty');

                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d');
                const settings = track && typeof track.getSettings === 'function' ? track.getSettings() : {};

                if (usedRegionCrop) {
                    canvas.width = vw;
                    canvas.height = vh;
                    ctx.drawImage(capVideo, 0, 0, vw, vh);
                } else if (settings.displaySurface === 'browser') {
                    const rect = container.getBoundingClientRect();
                    const scaleX = vw / Math.max(1, window.innerWidth);
                    const scaleY = vh / Math.max(1, window.innerHeight);
                    const sx = Math.max(0, Math.round(rect.left * scaleX));
                    const sy = Math.max(0, Math.round(rect.top * scaleY));
                    const sw = Math.min(vw - sx, Math.max(1, Math.round(rect.width * scaleX)));
                    const sh = Math.min(vh - sy, Math.max(1, Math.round(rect.height * scaleY)));
                    canvas.width = sw;
                    canvas.height = sh;
                    ctx.drawImage(capVideo, sx, sy, sw, sh, 0, 0, sw, sh);
                } else {
                    canvas.width = vw;
                    canvas.height = vh;
                    ctx.drawImage(capVideo, 0, 0, vw, vh);
                }

                const dataUrl = canvas.toDataURL(outMime, 0.95);
                if (!dataUrl || dataUrl.length < 1500) {
                    throw new Error('Captured canvas image was empty');
                }

                const capturedTimeLabel = timeStr === '00:00:00' ? 'Live Frame' : timeStr;
                renderCapturedThumbPreview(dataUrl, filename, capturedTimeLabel, true, {
                    source: 'browser-region',
                    qualityLabel: `Clean Browser Live Snap (${canvas.width}x${canvas.height} · No Cookies)`,
                    ext: chosenFormat
                }, activeUrl);
                logToConsole(`[Live Snap] Captured clean ${canvas.width}x${canvas.height} ${chosenFormat.toUpperCase()} frame at ${capturedTimeLabel} (UI hidden, no cookies)!`, 'success');
                return lastCapturedThumbData;
            } finally {
                try {
                    stream.getTracks().forEach(t => t.stop());
                } catch (e) {}
                document.documentElement.classList.remove('live-snap-cursor-hidden');
                if (shieldEl && shieldEl.parentNode) shieldEl.parentNode.removeChild(shieldEl);
                if (iframeEl) iframeEl.style.pointerEvents = prevIframePointerEvents;
                if (ytRestoreState && ytPlayerInstance) {
                    try {
                        if (typeof ytPlayerInstance.setPlaybackRate === 'function') {
                            ytPlayerInstance.setPlaybackRate(ytRestoreState.origRate || 1);
                        }
                        if (ytRestoreState.origMuted) {
                            if (typeof ytPlayerInstance.mute === 'function') ytPlayerInstance.mute();
                        } else {
                            if (typeof ytPlayerInstance.unMute === 'function') ytPlayerInstance.unMute();
                            if (typeof ytPlayerInstance.setVolume === 'function') ytPlayerInstance.setVolume(ytRestoreState.origVol);
                        }
                        if (ytRestoreState.origState !== 1 && typeof ytPlayerInstance.pauseVideo === 'function') {
                            ytPlayerInstance.pauseVideo();
                        }
                    } catch (e) {}
                }
            }
        } catch (err) {
            if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
                logToConsole('[Live Snap] Capture canceled.', 'info');
            } else {
                logToConsole(`[Live Snap Error] ${err?.message || 'Could not capture frame from browser player'}`, 'warning');
            }
            return null;
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = origHtml;
            }
        }
    };

    window.captureThumbnailFromPlayer = async function(requestedTime = null) {
        let timeStr = requestedTime;
        if (!timeStr) {
            const inputVal = document.getElementById('thumb-timestamp')?.value.trim();
            const playerSec = getPlayerCurrentTime();
            if (playerSec > 0) {
                timeStr = formatSecondsToHHMMSS(playerSec);
            } else if (inputVal && inputVal !== '00:00:00' && inputVal !== '0') {
                timeStr = inputVal;
            } else {
                timeStr = '00:00:00';
            }
        }
        const isDefaultZero = !timeStr || timeStr === '00:00:00' || timeStr === '0';

        // Find active video URL (prioritizing the currently active tab)
        const activeUrl = getPreferredActiveUrl();

        if (!activeUrl) {
            logToConsole('[Thumbnail] Please enter or paste a video link first to capture a thumbnail.', 'error');
            return;
        }

        const chosenFormat = document.getElementById('thumb-format')?.value === 'png' ? 'png' : 'jpg';
        const dedupeKey = `${activeUrl}|${isDefaultZero ? '00:00:00' : timeStr}|${chosenFormat}`;
        if (inFlightThumbCapture && inFlightThumbCapture.key === dedupeKey) {
            return await inFlightThumbCapture.promise;
        }

        const titleVal = document.getElementById('thumb-title')?.value.trim() || document.getElementById('section-title')?.value.trim() || '';
        const thumbTimeInput = document.getElementById('thumb-timestamp');
        if (thumbTimeInput) thumbTimeInput.value = isDefaultZero ? '' : timeStr;
        updateActionBtnForTab();

        const btn = document.getElementById('btn-player-capture-thumb');
        const origHtml = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> <span>${isDefaultZero ? 'Loading Cover...' : `Extracting ${timeStr}...`}</span>`;
        }

        const runCapture = async () => {
        const showCapturedPreview = (thumbUrl, filename, capturedTime, isFrame = true, meta = {}) => {
            renderCapturedThumbPreview(thumbUrl, filename, capturedTime || timeStr, isFrame, {
                ...meta,
                requestedTimestamp: isDefaultZero ? '' : timeStr
            }, activeUrl);
        };

        // If player is at 00:00:00 (default), resolve official high-resolution default cover via backend
        if (isDefaultZero) {
            logToConsole('[Thumbnail] Player at 00:00:00 (default) - Fetching highest-resolution official cover...', 'info');
            try {
                const res = await fetch('/api/fetch-thumbnail', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url: activeUrl, timestamp: '', title: titleVal, format: chosenFormat })
                });
                const data = await res.json();
                if (data && data.success && data.thumbnailUrl) {
                    showCapturedPreview(data.thumbnailUrl, data.filename, '00:00:00', false, data);
                    logToConsole(`[Thumbnail Captured] Loaded official ${data.qualityLabel || 'HD'} cover!`, 'success');
                    return data;
                }
            } catch (e) {}
            const ytId = extractYtId(activeUrl);
            if (ytId) {
                const maxRes = `https://img.youtube.com/vi/${ytId}/maxresdefault.jpg`;
                showCapturedPreview(maxRes, `${sanitizeFilename(titleVal) || ytId}_default_cover.jpg`, '00:00:00', false);
                return lastCapturedThumbData;
            }
        }

        logToConsole(`[Thumbnail] Extracting ${chosenFormat.toUpperCase()} frame snapshot at ${timeStr}...`, 'system');

        try {
            const res = await fetch('/api/fetch-thumbnail', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: activeUrl, timestamp: timeStr, title: titleVal, format: chosenFormat })
            });
            const data = await res.json();
            if (data && data.success && data.thumbnailUrl) {
                showCapturedPreview(data.thumbnailUrl, data.filename, data.timestamp || timeStr, data.isFrame !== false, data);
                if (data.isFrame) {
                    logToConsole(`[Thumbnail Captured] Extracted ${data.qualityLabel || 'HD'} frame at ${timeStr}! Ready to download.`, 'success');
                } else {
                    logToConsole(`[Thumbnail Notice] ${data.errorNotice || 'Loaded official high-resolution cover!'}`, 'system');
                    if (data.botBlocked) updateCookieStatus();
                }
                return data;
            } else {
                throw new Error(data?.error || 'Could not extract frame at timestamp');
            }
        } catch (err) {
            logToConsole(`[Thumbnail Notice] Frame extraction fallback: ${err.message}`, 'warning');
            const ytId = extractYtId(activeUrl);
            if (ytId) {
                const maxRes = `https://img.youtube.com/vi/${ytId}/maxresdefault.jpg`;
                showCapturedPreview(maxRes, `${ytId}_cover.jpg`, '00:00:00', false);
                logToConsole(`[Thumbnail Captured] Loaded default video cover for ${ytId}.`, 'success');
            }
            return lastCapturedThumbData;
        }
        }; // end runCapture

        const capturePromise = runCapture();
        inFlightThumbCapture = { key: dedupeKey, promise: capturePromise };
        try {
            return await capturePromise;
        } finally {
            if (inFlightThumbCapture && inFlightThumbCapture.promise === capturePromise) {
                inFlightThumbCapture = null;
            }
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = origHtml;
            }
        }
    };

    window.closeCapturedThumb = function() {
        const card = document.getElementById('captured-thumbnail-card');
        if (card) card.classList.add('hidden');
    };

    function dataUrlToBlob(dataUrl) {
        if (!dataUrl || !dataUrl.startsWith('data:')) return null;
        const commaIdx = dataUrl.indexOf(',');
        if (commaIdx === -1) return null;
        const header = dataUrl.slice(5, commaIdx);
        const mime = header.split(';')[0] || 'application/octet-stream';
        const binStr = atob(dataUrl.slice(commaIdx + 1));
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        return new Blob([bytes], { type: mime });
    }

    function showDownloadReadyBar(href, filename) {
        const bar = document.getElementById('download-ready-bar');
        const link = document.getElementById('download-ready-link');
        const nameEl = document.getElementById('download-ready-name');
        const multiList = document.getElementById('download-ready-multi-list');
        if (!bar || !link || !href) return;
        link.href = href;
        link.style.display = '';
        if (filename) link.download = filename;
        if (nameEl) nameEl.textContent = filename ? `Ready: ${filename}` : 'Ready to save';
        if (multiList) {
            multiList.innerHTML = '';
            multiList.classList.add('hidden');
        }
        bar.classList.remove('hidden');
    }

    function showDownloadReadyMulti(files) {
        const bar = document.getElementById('download-ready-bar');
        const link = document.getElementById('download-ready-link');
        const nameEl = document.getElementById('download-ready-name');
        const multiList = document.getElementById('download-ready-multi-list');
        if (!bar || !multiList || !Array.isArray(files) || files.length === 0) return;

        if (files.length === 1) {
            showDownloadReadyBar(`/api/download-file?token=${files[0].downloadToken}`, files[0].fileName);
            return;
        }
        if (nameEl) nameEl.textContent = `Batch Ready: ${files.length} clips extracted`;
        if (link) link.style.display = 'none';
        multiList.innerHTML = files.map((f, idx) => {
            const href = `/api/download-file?token=${encodeURIComponent(f.downloadToken)}`;
            return `<div class="download-ready-multi-item">
                <span><i class="fa-solid fa-film" style="color:#a78bfa;margin-right:6px;"></i>#${idx + 1} ${escapeHtml(f.fileName)}</span>
                <a class="btn btn-primary btn-sm" href="${href}" download="${escapeAttr(f.fileName)}"><i class="fa-solid fa-download"></i> Save</a>
            </div>`;
        }).join('');
        multiList.classList.remove('hidden');
        bar.classList.remove('hidden');
    }

    window.downloadCapturedThumbnail = async function() {
        if (!lastCapturedThumbData) return;
        const filename = lastCapturedThumbData.filename || `thumbnail_${(lastCapturedThumbData.timestamp || 'frame').replace(/:/g, '-')}.jpg`;
        const downloadUrl = lastCapturedThumbData.downloadUrl || lastCapturedThumbData.thumbnailUrl;
        if (!downloadUrl) return;

        try {
            // Convert data: URLs synchronously so iOS Safari preserves tap gesture context
            const syncBlob = dataUrlToBlob(downloadUrl);
            const blob = syncBlob || await (await fetch(downloadUrl)).blob();
            const url = URL.createObjectURL(blob);
            triggerFileDownload(url, filename, { revokeMs: 60000, showReadyBar: true });
            logToConsole(`[Thumbnail Downloaded] Saved "${filename}" to your device (or tap "Save File" above on iPhone/Safari)!`, 'success');
        } catch (e) {
            window.open(downloadUrl, '_blank');
        }
    };

    window.copyCapturedThumbToClipboard = async function() {
        const thumbUrl = lastCapturedThumbData?.thumbnailUrl || lastCapturedThumbData?.downloadUrl;
        if (!thumbUrl) return;
        try {
            const syncBlob = dataUrlToBlob(thumbUrl);
            let blob = syncBlob || await (await fetch(thumbUrl)).blob();
            // Browser ClipboardItem requires image/png in Chromium/Safari; convert JPEG/WebP transparently
            if (blob.type !== 'image/png') {
                const bitmap = await createImageBitmap(blob);
                const c = document.createElement('canvas');
                c.width = bitmap.width;
                c.height = bitmap.height;
                c.getContext('2d').drawImage(bitmap, 0, 0);
                bitmap.close();
                blob = await new Promise(resolve => c.toBlob(resolve, 'image/png'));
            }
            await navigator.clipboard.write([
                new ClipboardItem({ 'image/png': blob })
            ]);
            logToConsole('[Clipboard] Thumbnail copied directly to your clipboard!', 'success');
        } catch (e) {
            logToConsole('[Clipboard] Right-click the image or click Download Image to save.', 'system');
        }
    };

    window.syncThumbnailTimeFromPlayer = function() {
        const sec = getPlayerCurrentTime();
        const timeStr = formatSecondsToHHMMSS(sec);
        const thumbTime = document.getElementById('thumb-timestamp');
        if (sec <= 0 || timeStr === '00:00:00') {
            if (thumbTime) {
                thumbTime.value = '';
                thumbTime.dispatchEvent(new Event('input'));
            }
            if (typeof window.resetThumbnailToDefaultCover === 'function') {
                window.resetThumbnailToDefaultCover();
            }
            logToConsole('[Thumbnail] Player is at 00:00:00 (default) - Loaded official 1080p Full HD default cover.', 'success');
            return;
        }
        if (thumbTime) {
            thumbTime.value = timeStr;
            thumbTime.dispatchEvent(new Event('input'));
            updateActionBtnForTab();
            updateGeneratedCommand();
            logToConsole(`[Thumbnail] Set timestamp to ${timeStr} (${Math.floor(sec)}s) — click "Download Frame (${timeStr})" below to save.`, 'info');
        }
    };

    // --- Jump Player to Timestamp (Interactive Transcript Click) ---
    window.jumpToPlayerTimestamp = async function(seconds, timeLabel, rowElem) {
        if (typeof seconds !== 'number' || isNaN(seconds)) return;
        suppressAutoSyncUntil = Date.now() + 2500;
        manualStartEditActive = true;

        // If player is hidden or not embedded yet, embed it using the active URL
        if (activePlayerType === 'none' || !mediaPlayerCard || mediaPlayerCard.classList.contains('hidden')) {
            const urlInputIds = ['tags-url', 'section-url', 'quick-url'];
            let activeUrl = lastActiveUrl;
            for (const id of urlInputIds) {
                const val = document.getElementById(id)?.value.trim();
                if (val) {
                    activeUrl = val;
                    break;
                }
            }
            if (activeUrl) {
                await embedVideoPlayer(activeUrl, 'auto');
                await new Promise(r => setTimeout(r, 600));
            }
        }

        // Expand player container if collapsed
        const container = document.getElementById('player-iframe-container');
        if (container && container.style.display === 'none') {
            togglePlayerExpand();
        }

        let jumped = false;

        // Twitch Player seek & play
        if (activePlayerType === 'twitch' && twitchPlayerInstance) {
            try {
                if (typeof twitchPlayerInstance.seek === 'function') {
                    twitchPlayerInstance.seek(seconds);
                    if (typeof twitchPlayerInstance.play === 'function') {
                        twitchPlayerInstance.play();
                    }
                    jumped = true;
                }
            } catch (err) {
                console.warn('[Twitch Seek Error]', err);
            }
        }

        // YouTube Player seek & play
        if (activePlayerType === 'youtube' && ytPlayerInstance) {
            try {
                if (typeof ytPlayerInstance.seekTo === 'function') {
                    ytPlayerInstance.seekTo(seconds, true);
                    if (typeof ytPlayerInstance.playVideo === 'function') {
                        ytPlayerInstance.playVideo();
                    }
                    jumped = true;
                }
            } catch (err) {
                console.warn('[YouTube Seek Error]', err);
            }
        }

        // HTML5 Video Player (if embedded)
        const html5Video = document.querySelector('#player-iframe-container video');
        if (html5Video) {
            html5Video.currentTime = seconds;
            html5Video.play().catch(() => {});
            jumped = true;
        }

        // Scroll smoothly to player
        if (mediaPlayerCard && !mediaPlayerCard.classList.contains('hidden')) {
            mediaPlayerCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }

        // Highlight clicked row
        document.querySelectorAll('.transcript-interactive-row').forEach(r => r.classList.remove('active'));
        if (rowElem) {
            rowElem.classList.add('active');
        }

        if (jumped) {
            logToConsole(`[Player] Jumped player to timestamp: ${timeLabel || formatSecondsToHHMMSS(seconds)} (${Math.floor(seconds)}s)`, 'success');
        } else {
            logToConsole(`[Player] Selected timestamp ${timeLabel || formatSecondsToHHMMSS(seconds)}. Video ready in player.`, 'info');
        }
    };

    // --- Modal Inspector Controls ---
    copyCmdBtn.addEventListener('click', () => {
        cmdModalOverlay.classList.remove('hidden');
    });

    window.closeCmdModal = function() {
        cmdModalOverlay.classList.add('hidden');
    };

    window.copyCliCommand = function() {
        const cmd = buildCommandForActiveTab();
        navigator.clipboard.writeText(cmd).then(() => {
            logToConsole('[Clipboard] CLI command line copied to clipboard!', 'success');
        });
    };

    // --- Console Log Helper ---
    const MAX_CONSOLE_LINES = 80;

    function logToConsole(message, type = 'info', isProgress = false) {
        if (!message) return;
        
        let effectiveType = type;
        if (message.includes('Sign in to confirm you’re not a bot') || message.includes('Sign in to confirm you\'re not a bot') || message.includes('ERROR:')) {
            effectiveType = 'error';
        } else if (message.includes('WARNING:')) {
            effectiveType = 'system';
        }

        // Detect progress updates e.g. [download] 12% ...
        const isDownloadProgress = isProgress || message.startsWith('[download]');
        const lastLine = consoleOutput.lastElementChild;

        if (isDownloadProgress && lastLine && lastLine.classList.contains('progress-line')) {
            // Update existing progress line in-place to prevent DOM clutter
            const timestamp = new Date().toLocaleTimeString();
            lastLine.innerHTML = `<span style="opacity: 0.6;">[${timestamp}]</span> <span>${escapeHtml(message)}</span>`;
        } else {
            // Create new log line
            const line = document.createElement('div');
            line.className = `log-line ${effectiveType}${isDownloadProgress ? ' progress-line' : ''}`;
            
            const timestamp = new Date().toLocaleTimeString();
            line.innerHTML = `<span style="opacity: 0.6;">[${timestamp}]</span> <span>${escapeHtml(message)}</span>`;

            consoleOutput.appendChild(line);

            // Cap maximum lines in DOM to avoid freezing browser memory
            while (consoleOutput.children.length > MAX_CONSOLE_LINES) {
                consoleOutput.removeChild(consoleOutput.firstChild);
            }
        }

        consoleOutput.scrollTop = consoleOutput.scrollHeight;

        // Update collapsed Studio Console live ticker & error badge
        const previewEl = document.getElementById('console-last-line-preview');
        if (previewEl) previewEl.textContent = message;
        if (effectiveType === 'error' && consoleOutput.style.display === 'none') {
            unreadConsoleErrors += 1;
            const errBadge = document.getElementById('console-error-badge');
            if (errBadge) {
                errBadge.textContent = `${unreadConsoleErrors} error${unreadConsoleErrors === 1 ? '' : 's'}`;
                errBadge.classList.remove('hidden');
            }
        }
    }

    function escapeHtml(text) {
        return text.replace(/&/g, "&amp;")
                   .replace(/</g, "&lt;")
                   .replace(/>/g, "&gt;");
    }

    // Clear console
    clearConsoleBtn.addEventListener('click', () => {
        consoleOutput.innerHTML = '';
        unreadConsoleErrors = 0;
        document.getElementById('console-error-badge')?.classList.add('hidden');
        logToConsole('[System] Console output log cleared.', 'system');
    });

    // Copy entire log
    copyLogBtn.addEventListener('click', () => {
        const logText = consoleOutput.innerText;
        navigator.clipboard.writeText(logText).then(() => {
            logToConsole('[Clipboard] Console logs copied to clipboard!', 'success');
        });
    });

    // --- YouTube Video ID Helper ---
    function extractYtId(url) {
        if (!url) return null;
        const pathMatch = url.match(/(?:youtube\.com\/(?:shorts\/|live\/|embed\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[?&#\/]|$)/i);
        if (pathMatch && pathMatch[1]) return pathMatch[1];
        const queryMatch = url.match(/[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/i);
        return (queryMatch && queryMatch[1]) ? queryMatch[1] : null;
    }

    // --- Live Download Progress Bar Handlers ---
    const progressCard = document.getElementById('download-progress-card');
    const progressFill = document.getElementById('progress-bar-fill');
    const progressPercentVal = document.getElementById('progress-percent-val');
    const progressSpeedText = document.getElementById('progress-speed-text');
    const progressEtaText = document.getElementById('progress-eta-text');
    const progressStatusTitle = document.getElementById('progress-status-title');
    const cancelDownloadBtn = document.getElementById('btn-cancel-download');
    let activeDownloadAbortController = null;

    function showProgressBar(title = 'Downloading Media...', { cancellable = false } = {}) {
        if (!progressCard) return;
        progressCard.classList.remove('hidden');
        if (progressStatusTitle) progressStatusTitle.textContent = title;
        if (progressFill) progressFill.style.width = '0%';
        if (progressPercentVal) progressPercentVal.textContent = '0%';
        if (progressSpeedText) progressSpeedText.innerHTML = '<i class="fa-solid fa-gauge-high"></i> Speed: Connecting...';
        if (progressEtaText) progressEtaText.innerHTML = '<i class="fa-regular fa-clock"></i> ETA: Calculating...';
        if (cancelDownloadBtn) cancelDownloadBtn.classList.toggle('hidden', !cancellable);
    }

    function updateProgressBar(percent, speed, eta, statusText = null) {
        if (!progressCard) return;
        const validPercent = Math.min(100, Math.max(0, parseFloat(percent || 0)));
        if (progressFill) progressFill.style.width = `${validPercent}%`;
        if (progressPercentVal) progressPercentVal.textContent = `${validPercent.toFixed(1)}%`;
        if (statusText && progressStatusTitle) progressStatusTitle.textContent = statusText;
        if (speed && progressSpeedText) progressSpeedText.innerHTML = `<i class="fa-solid fa-gauge-high"></i> ${speed}`;
        if (eta && progressEtaText) progressEtaText.innerHTML = `<i class="fa-regular fa-clock"></i> ETA ${eta}`;
    }

    function finishProgressBar(success = true, customTitle = null) {
        if (!progressCard) return;
        if (cancelDownloadBtn) cancelDownloadBtn.classList.add('hidden');
        if (success) {
            if (progressFill) progressFill.style.width = '100%';
            if (progressPercentVal) progressPercentVal.textContent = '100%';
            if (progressStatusTitle) progressStatusTitle.textContent = customTitle || 'Process Complete!';
        } else {
            if (progressStatusTitle) progressStatusTitle.textContent = customTitle || 'Process Finished';
        }
        setTimeout(() => {
            if (progressCard && !isTaskRunning) progressCard.classList.add('hidden');
        }, 3000);
    }

    function hideProgressBar() {
        if (cancelDownloadBtn) cancelDownloadBtn.classList.add('hidden');
        if (progressCard) progressCard.classList.add('hidden');
    }

    window.cancelActiveDownload = function() {
        if (activeDownloadAbortController) {
            logToConsole('[Cancelled] Aborting active download and cleaning up server process...', 'system');
            try { activeDownloadAbortController.abort(); } catch (e) {}
            activeDownloadAbortController = null;
        }
    };

    // --- Overwrite Confirmation Handler ---
    let pendingExecutionFn = null;

    function openOverwriteModal(fileName, onConfirm) {
        const modal = document.getElementById('overwrite-modal-overlay');
        const nameSpan = document.getElementById('overwrite-file-name');
        const confirmBtn = document.getElementById('btn-confirm-overwrite');
        if (!modal || !confirmBtn) {
            onConfirm();
            return;
        }

        if (nameSpan) nameSpan.textContent = fileName;
        pendingExecutionFn = onConfirm;
        modal.classList.remove('hidden');

        confirmBtn.onclick = () => {
            modal.classList.add('hidden');
            if (pendingExecutionFn) {
                const fn = pendingExecutionFn;
                pendingExecutionFn = null;
                fn();
            }
        };
    }

    function cancelOverwriteModal() {
        const modal = document.getElementById('overwrite-modal-overlay');
        if (modal) modal.classList.add('hidden');
        pendingExecutionFn = null;
        logToConsole('[Cancelled] Operation cancelled. Existing file preserved.', 'system');
        resetExecutionState();
    }
    window.cancelOverwriteModal = cancelOverwriteModal;

    function resetExecutionState() {
        isTaskRunning = false;
        if (actionBtn) {
            actionBtn.disabled = false;
            actionBtn.style.opacity = '1';
        }
    }

    function getTargetOutputFileForCheck() {
        let val = '';
        if (activeTabId === 'tab-quick-download' || activeTabId === 'tab-quick-downloader') {
            val = document.getElementById('quick-output')?.value || '';
            const titleVal = document.getElementById('quick-title')?.value.trim();
            if (titleVal && val) {
                const clean = sanitizeFilename(titleVal);
                if (val.includes('%(title)s')) {
                    val = val.replace(/%\(title\)s/g, clean);
                } else {
                    const lastSlash = Math.max(val.lastIndexOf('\\'), val.lastIndexOf('/'));
                    if (lastSlash !== -1) {
                        val = val.substring(0, lastSlash + 1) + clean + '.mp4';
                    }
                }
            }
        } else if (activeTabId === 'tab-section-clipper') {
            val = document.getElementById('section-output')?.value || '';
            const titleVal = document.getElementById('section-title')?.value.trim();
            if (titleVal && val) {
                const clean = sanitizeFilename(titleVal);
                if (val.includes('%(title)s')) {
                    val = val.replace(/%\(title\)s/g, clean);
                } else {
                    const lastSlash = Math.max(val.lastIndexOf('\\'), val.lastIndexOf('/'));
                    if (lastSlash !== -1) {
                        val = val.substring(0, lastSlash + 1) + clean + '.mp4';
                    }
                }
            }
        } else if (activeTabId === 'tab-file-converter') {
            const name = document.getElementById('convert-name')?.value.trim() || 'converted_clip';
            val = `downloads/${name}.mp4`;
        }
        return val || '';
    }

    let activeFileHandle = null;

    // --- Execution Handler ---
    actionBtn.addEventListener('click', async () => {
        if (isTaskRunning) return;
        activeFileHandle = null;

        const singleFileTabs = ['tab-quick-download', 'tab-section-clipper', 'tab-silence-cutter', 'tab-file-converter'];

        // 0. Validate URL & timestamp ranges BEFORE opening Save As picker
        if (activeTabId === 'tab-quick-download') {
            const qUrl = document.getElementById('quick-url')?.value.trim();
            if (!qUrl) {
                logToConsole('[Error] Please enter or paste a Media Link URL first.', 'error');
                return;
            }
        } else if (activeTabId === 'tab-section-clipper') {
            const sUrl = document.getElementById('section-url')?.value.trim();
            if (!sUrl) {
                logToConsole('[Error] Please pick a VOD or enter a Video Link URL first.', 'error');
                return;
            }
            const startSec = parseTimestampToSeconds(document.getElementById('section-start')?.value);
            const endSec = parseTimestampToSeconds(document.getElementById('section-end')?.value);
            if (endSec <= startSec) {
                updateSectionDurationDisplay();
                logToConsole('[Error] Invalid time range: End Time must be greater than Start Time.', 'error');
                return;
            }
        } else if (activeTabId === 'tab-multi-section') {
            const mUrl = document.getElementById('multi-url')?.value.trim();
            if (!mUrl) {
                logToConsole('[Error] Please enter a Video Link URL for Batch Queue first.', 'error');
                return;
            }
            const queuedCount = rangesListUl ? rangesListUl.querySelectorAll('.range-item').length : 0;
            if (queuedCount === 0) {
                logToConsole('[Error] Add at least one time range (or click + Queue in Single Clip) before starting a batch download.', 'error');
                return;
            }
        }

        // 1. Open Save As Folder Picker FIRST before initiating download process (Single-file operations only)
        if (singleFileTabs.includes(activeTabId) && typeof window.showSaveFilePicker === 'function') {
            let suggestedTitle = '';
            if (activeTabId === 'tab-quick-download') suggestedTitle = document.getElementById('quick-title')?.value.trim();
            else if (activeTabId === 'tab-section-clipper') suggestedTitle = document.getElementById('section-title')?.value.trim();
            else if (activeTabId === 'tab-silence-cutter') suggestedTitle = document.getElementById('silence-title')?.value.trim();
            else if (activeTabId === 'tab-file-converter') suggestedTitle = document.getElementById('convert-name')?.value.trim();

            let ext = 'mp4';
            if (activeTabId === 'tab-quick-download') {
                const fmtVal = document.getElementById('quick-format')?.value || '';
                if (fmtVal === 'audio_mp3' || fmtVal.includes('bestaudio') || fmtVal.includes('mp3')) ext = 'mp3';
                else if (fmtVal === 'audio_m4a' || fmtVal.includes('m4a')) ext = 'm4a';
            } else if (activeTabId === 'tab-section-clipper') {
                const presetVal = document.getElementById('section-format-preset')?.value || '';
                if (presetVal === 'mp3') ext = 'mp3';
            } else if (activeTabId === 'tab-file-converter') {
                const presetVal = document.getElementById('convert-preset')?.value || '';
                if (presetVal === 'audio') ext = 'mp3';
            }

            let suggestedName = suggestedTitle ? sanitizeFilename(suggestedTitle) : 'Video_Clip';
            if (activeTabId === 'tab-section-clipper') {
                const sVal = (document.getElementById('section-start')?.value.trim() || '00:00:00').replace(/[:.]/g, '-');
                const eVal = (document.getElementById('section-end')?.value.trim() || '00:01:00').replace(/[:.]/g, '-');
                const cropVal = document.getElementById('section-crop-mode')?.value || 'original';
                const cropTag = (ext === 'mp4' && (cropVal === 'vertical_crop' || cropVal === 'vertical_blur')) ? '_9x16' : '';
                suggestedName += `_${sVal}_to_${eVal}${cropTag}`;
            }
            if (!suggestedName.toLowerCase().endsWith('.' + ext)) {
                suggestedName += '.' + ext;
            }

            let mimeType = 'video/mp4';
            if (ext === 'mp3') mimeType = 'audio/mpeg';
            else if (ext === 'm4a') mimeType = 'audio/m4a';

            try {
                activeFileHandle = await window.showSaveFilePicker({
                    suggestedName: suggestedName,
                    types: [{
                        description: `${ext.toUpperCase()} File`,
                        accept: { [mimeType]: [`.${ext}`] }
                    }]
                });
            } catch (err) {
                logToConsole('[Cancelled] Save location not selected. Download process aborted.', 'info');
                return; // User cancelled the Save As dialog — abort execution entirely
            }
        }

        let fileExists = false;
        let existingFileName = '';
        if (activeTabId === 'tab-file-converter') {
            const targetPath = getTargetOutputFileForCheck();
            if (targetPath && !targetPath.includes('%(')) {
                try {
                    const checkRes = await fetch('/api/check-file', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ filePath: targetPath })
                    });
                    const checkData = await checkRes.json();
                    if (checkData.success && checkData.exists) {
                        fileExists = true;
                        existingFileName = checkData.fileName || targetPath;
                    }
                } catch (e) {}
            }
        }

        const cmd = buildCommandForActiveTab();

        const runExecutionLogic = async () => {
            logToConsole(`[Execute] Triggered execution for active tool tab [${activeTabId}]`, 'system');
            logToConsole(`$ ${cmd}`, 'info');

            isTaskRunning = true;
            actionBtn.disabled = true;
            actionBtn.style.opacity = '0.7';

            if (activeTabId === 'tab-emote-fetcher') {
                await startVodEmoteScan();
                resetExecutionState();
                return;
            }

            if (activeTabId === 'tab-ai-image') {
                const origBtnSpan = actionBtn.querySelector('span')?.textContent;
                if (actionBtn.querySelector('span')) actionBtn.querySelector('span').textContent = 'Generating...';
                try {
                    await generateAiImageWithUnsloth();
                } catch (aiErr) {
                    showAiStageNotice(`<strong>Generation error:</strong> ${escapeHtml(aiErr.message || String(aiErr))}`, 'error');
                    logToConsole(`[AI Image Studio Error] ${aiErr.message || aiErr}`, 'error');
                } finally {
                    resetExecutionState();
                    if (origBtnSpan && actionBtn.querySelector('span')) updateActionBtnForTab();
                }
                return;
            }

            if (activeTabId === 'tab-yt-thumbnail') {
                const url = document.getElementById('thumb-url')?.value.trim();

                if (!url) {
                    logToConsole('[Error] Please enter a valid YouTube, Twitch, or Kick URL.', 'error');
                    resetExecutionState();
                    return;
                }

                await downloadThumbnailImage();
                resetExecutionState();
                return;
            }

            if (activeTabId === 'tab-yt-tags') {
                const tagsUrl = document.getElementById('tags-url')?.value.trim();
                const mode = document.querySelector('input[name="analysis-mode"]:checked')?.value || 'tags';
                const resultsCard = document.getElementById('extracted-results-card');
                const resultsTitle = document.getElementById('results-card-title');
                const resultsIcon = document.getElementById('results-card-icon');
                const textBox = document.getElementById('results-text-box');

                if (!tagsUrl) {
                    logToConsole('[Error] Please enter a YouTube channel name / @handle or a video link first.', 'error');
                    resetExecutionState();
                    return;
                }

                if (mode === 'tags') {
                    await window.fetchFullMetadataForUrl(tagsUrl, { explicit: true });
                } else if (mode === 'transcript') {
                    if (isLikelyChannelTarget(tagsUrl)) {
                        logToConsole('[Info] That is a YouTube channel — loading their latest uploads so you can click any video to transcribe!', 'system');
                        await window.fetchFullMetadataForUrl(tagsUrl, { explicit: true });
                        resetExecutionState();
                        return;
                    }
                    const startVal = (document.getElementById('transcript-start')?.value || '').trim();
                    const endVal = (document.getElementById('transcript-end')?.value || '').trim();
                    const isFull = endVal.toLowerCase() === 'full';
                    const hasRange = Boolean(!isFull && (startVal || endVal));
                    const detectSpeakers = document.getElementById('transcript-detect-speakers')?.checked !== false;
                    const langVal = document.getElementById('transcript-lang')?.value || 'en';
                    const plat = detectTranscriptPlatform(tagsUrl);
                    const engineToUse = (selectedTranscriptEngine === 'captions' && (!plat || plat.isYouTube)) ? 'captions' : 'whisper';
                    const contextTitle = document.getElementById('thumb-title')?.value.trim() || document.getElementById('section-title')?.value.trim() || '';
                    const rangeMsg = isFull ? ' (Full Stream)' : (hasRange ? ` (${startVal || '00:00:00'} - ${endVal})` : ` (${engineToUse === 'captions' ? 'Fast YT Captions' : 'Whisper AI · Auto'})`);

                    logToConsole(`[AI Transcript] Extracting ${plat ? plat.label + ' ' : ''}transcript${rangeMsg}${detectSpeakers ? ' + Speaker Colors' : ''}...`, 'system');
                    showProgressBar(engineToUse === 'captions' ? 'Fetching YouTube captions...' : 'Connecting & preparing speech audio...');
                    updateProgressBar(5, engineToUse === 'captions' ? 'Instant Subs' : 'Connecting...', 'Starting');

                    try {
                        const response = await fetch('/api/fetch-transcript', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                url: tagsUrl,
                                start: isFull ? '' : startVal,
                                end: isFull ? '' : endVal,
                                full: isFull,
                                engine: engineToUse,
                                detectSpeakers,
                                language: langVal,
                                title: contextTitle
                            })
                        });

                        if (response.ok && response.body) {
                            const reader = response.body.getReader();
                            const decoder = new TextDecoder();
                            let buffer = '';

                            while (true) {
                                const { done, value } = await reader.read();
                                if (done) break;

                                buffer += decoder.decode(value, { stream: true });
                                const lines = buffer.split('\n');
                                buffer = lines.pop();

                                for (const line of lines) {
                                    if (!line.trim()) continue;
                                    try {
                                        const data = JSON.parse(line.trim());
                                        if (data.type === 'progress') {
                                            updateProgressBar(data.percent, data.speed || 'Whisper AI', data.eta || 'Compiling');
                                            if (progressStatusTitle) progressStatusTitle.textContent = data.status || 'Compiling dialogue timestamps...';
                                        } else if (data.type === 'result') {
                                            if (data.success && data.transcript) {
                                                updateProgressBar(100, 'Complete', '0s');
                                                if (progressStatusTitle) progressStatusTitle.textContent = 'Transcription Complete!';
                                                setTimeout(() => {
                                                    hideProgressBar();
                                                }, 800);

                                                const videoBlock = document.getElementById('results-video-tags-block');
                                                const channelBlock = document.getElementById('results-channel-tags-block');
                                                const channelProfile = document.getElementById('results-channel-profile');
                                                const channelTagsNote = document.getElementById('results-channel-tags-note');
                                                const recentVideosBlock = document.getElementById('results-recent-videos-block');
                                                const metaPills = document.getElementById('results-meta-pills');
                                                const bodyHeaderTitle = document.getElementById('results-body-header-title');
                                                const noticeBanner = document.getElementById('results-notice-banner');
                                                const isYtSubs = data.source === 'youtube-autosub';
                                                const isGroq = data.source === 'groq-whisper';
                                                const spkCount = Number(data.speakerCount || (Array.isArray(data.speakers) ? data.speakers.length : 0));

                                                if (videoBlock) videoBlock.style.display = 'none';
                                                if (channelBlock) channelBlock.style.display = 'none';
                                                if (channelProfile) channelProfile.classList.add('hidden');
                                                if (channelTagsNote) channelTagsNote.classList.add('hidden');
                                                if (recentVideosBlock) recentVideosBlock.classList.add('hidden');
                                                if (metaPills) {
                                                    const pills = [];
                                                    if (plat) {
                                                        pills.push(`<span class="meta-stat-pill"><i class="${plat.icon}"></i> ${escapeHtml(plat.label)}</span>`);
                                                    }
                                                    const engineLabel = isYtSubs
                                                        ? 'YouTube Timed Captions'
                                                        : (isGroq ? 'Groq Turbo (large-v3-turbo)' : `Whisper AI${data.model ? ` (${escapeHtml(data.model)})` : ''}`);
                                                    const engineIcon = isYtSubs ? 'fa-closed-captioning' : (isGroq ? 'fa-bolt' : 'fa-brain');
                                                    pills.push(`<span class="meta-stat-pill"><i class="fa-solid ${engineIcon}"></i> ${engineLabel}</span>`);
                                                    if (spkCount > 0) {
                                                        pills.push(`<span class="meta-stat-pill speaker-stat-pill"><i class="fa-solid fa-users"></i> ${spkCount} Speaker${spkCount === 1 ? '' : 's'} Detected</span>`);
                                                    }
                                                    if (data.language) {
                                                        pills.push(`<span class="meta-stat-pill"><i class="fa-solid fa-language"></i> ${escapeHtml(String(data.language).toUpperCase())}</span>`);
                                                    }
                                                    metaPills.innerHTML = pills.join('');
                                                    metaPills.classList.remove('hidden');
                                                }
                                                if (bodyHeaderTitle) bodyHeaderTitle.innerHTML = `<i class="fa-solid ${isYtSubs ? 'fa-closed-captioning' : (isGroq ? 'fa-bolt' : 'fa-brain')}"></i> ${isYtSubs ? 'Interactive Timestamped Captions' : 'AI Speaker-Colored Transcript'}`;

                                                if (resultsTitle) resultsTitle.textContent = isYtSubs ? 'YouTube Captions & Interactive Transcript' : (isGroq ? 'AI Speech Transcript (Groq Turbo)' : 'AI Speech Transcript (Whisper AI)');
                                                if (resultsIcon) resultsIcon.className = `fa-solid ${isYtSubs ? 'fa-closed-captioning' : (isGroq ? 'fa-bolt' : 'fa-brain')} results-icon`;

                                                if (noticeBanner) {
                                                    if (data.notice) {
                                                        const rerunBtn = isYtSubs
                                                            ? ` <button type="button" class="btn-rerun-whisper" onclick="rerunTranscriptWithWhisper()"><i class="fa-solid fa-microphone-lines"></i> Run Whisper AI Voices</button>`
                                                            : '';
                                                        noticeBanner.innerHTML = `<i class="fa-solid fa-bolt"></i> <span>${escapeHtml(data.notice)}</span>${rerunBtn}`;
                                                        noticeBanner.classList.remove('hidden');
                                                    } else {
                                                        noticeBanner.classList.add('hidden');
                                                    }
                                                }

                                                if (textBox) {
                                                    renderInteractiveTranscript(data.transcript, {
                                                        segments: data.segments,
                                                        speakers: data.speakers,
                                                        speakerCount: spkCount,
                                                        showSpeakerColors: detectSpeakers
                                                    });
                                                }
                                                if (resultsCard) resultsCard.classList.remove('hidden');

                                                const turnCount = Array.isArray(data.segments) && data.segments.length ? data.segments.length : data.transcript.split(/\r?\n/).length;
                                                logToConsole(`[Success] ${isYtSubs ? 'YouTube captions' : 'Whisper AI transcript'} loaded (${turnCount} lines${spkCount > 1 ? `, ${spkCount} speakers color-coded` : ''})!`, 'success');
                                            } else {
                                                hideProgressBar();
                                                logToConsole(`[Error] ${data.error || 'Could not extract transcript for this video.'}`, 'error');
                                            }
                                        }
                                    } catch (parseErr) {
                                        // Ignore partial JSON parse errors
                                    }
                                }
                            }
                        } else {
                            hideProgressBar();
                            logToConsole('[Error] Failed to connect to transcript service.', 'error');
                        }
                    } catch (e) {
                        hideProgressBar();
                        logToConsole('[Error] Failed to connect to transcript service.', 'error');
                    }
                }

                resetExecutionState();
                return;
            }

            try {
                activeDownloadAbortController = new AbortController();
                showProgressBar('Connecting & Downloading Media...', { cancellable: true });
                const cropMode = activeTabId === 'tab-section-clipper' && (document.getElementById('section-format-preset')?.value !== 'mp3')
                    ? (document.getElementById('section-crop-mode')?.value || 'original')
                    : 'original';
                const response = await fetch('/api/execute', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        command: cmd,
                        tabId: activeTabId,
                        cropMode,
                        useGpu: Boolean(serverGpuInfo.available && gpuEncodingPreferred)
                    }),
                    signal: activeDownloadAbortController.signal
                });

                if (response.ok && response.body) {
                    const reader = response.body.getReader();
                    const decoder = new TextDecoder();
                    let buffer = '';

                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;

                        buffer += decoder.decode(value, { stream: true });
                        const lines = buffer.split('\n');
                        buffer = lines.pop();

                        for (const line of lines) {
                            if (!line.trim()) continue;
                            try {
                                const data = JSON.parse(line.trim());
                                if (data.text) {
                                    logToConsole(data.text, data.type || 'info', data.percent !== null);
                                }
                                if (data.percent !== null && data.percent !== undefined) {
                                    updateProgressBar(data.percent, data.speed, data.eta, data.status || null);
                                }
                                if (data.done) {
                                    const isSuccess = (activeTabId === 'tab-hdd-mirror') ? (typeof data.exitCode === 'number' && data.exitCode < 8) : (data.exitCode === 0);
                                    finishProgressBar(isSuccess);
                                    if (activeTabId === 'tab-hdd-mirror' && isSuccess) {
                                        logToConsole(`[Robocopy] HDD sync completed successfully (Exit Code: ${data.exitCode})!`, 'success');
                                    }
                                    if (isSuccess && Array.isArray(data.outputFiles) && data.outputFiles.length > 1) {
                                        showDownloadReadyMulti(data.outputFiles);
                                        logToConsole(`[Batch Ready] ${data.outputFiles.length} clips finished! Click each "Save" button in the green bar above to save them.`, 'success');
                                    } else if (isSuccess && data.downloadToken && data.fileName) {
                                        const fname = data.fileName;
                                        logToConsole(`[Download Ready] Streaming "${fname}" to your device...`, 'success');
                                        try {
                                            const dlUrl = `/api/download-file?token=${data.downloadToken}`;
                                            if (activeFileHandle) {
                                                const dlRes = await fetch(dlUrl);
                                                if (!dlRes.ok) {
                                                    const errText = await dlRes.text().catch(() => '');
                                                    throw new Error(`Server responded ${dlRes.status}: ${errText}`);
                                                }
                                                logToConsole(`[Saved] Streaming directly to selected file: "${activeFileHandle.name}"...`, 'success');
                                                const writable = await activeFileHandle.createWritable();
                                                if (dlRes.body && typeof dlRes.body.pipeTo === 'function') {
                                                    await dlRes.body.pipeTo(writable);
                                                } else {
                                                    const blob = await dlRes.blob();
                                                    await writable.write(blob);
                                                    await writable.close();
                                                }
                                                logToConsole(`[Saved] Successfully saved file to: "${activeFileHandle.name}"!`, 'success');
                                                activeFileHandle = null;
                                            } else {
                                                triggerFileDownload(dlUrl, fname, { showReadyBar: true });
                                                logToConsole(`[Saved] Download started for "${fname}" (tap "Save File" above if iOS Safari waits for confirmation).`, 'success');
                                            }
                                        } catch (dlErr) {
                                            logToConsole(`[Error] Could not save file: ${dlErr.message}`, 'error');
                                        }
                                    } else if (data.exitCode === 0 && !data.downloadToken) {
                                        logToConsole('[Warning] Download completed but no file token received from server.', 'system');
                                    }
                                }
                            } catch (e) {}
                        }
                    }
                } else if (!isServerConnected) {
                    runSimulatedExecution(cmd);
                } else {
                    finishProgressBar(false);
                    logToConsole(`[Error] Server returned HTTP ${response.status} while executing command.`, 'error');
                }
            } catch (err) {
                if (err && err.name === 'AbortError') {
                    finishProgressBar(false, 'Download Cancelled');
                    logToConsole('[Cancelled] Download stopped by user.', 'system');
                } else if (!isServerConnected) {
                    runSimulatedExecution(cmd);
                } else {
                    finishProgressBar(false);
                    logToConsole(`[Error] Connection to server interrupted: ${err.message}`, 'error');
                }
            } finally {
                activeDownloadAbortController = null;
                resetExecutionState();
            }
        };

        if (fileExists) {
            openOverwriteModal(existingFileName, runExecutionLogic);
        } else {
            runExecutionLogic();
        }
    });

    // Simulated execution mode when running standalone
    function runSimulatedExecution(cmd) {
        logToConsole('[Info] Running in Browser Client Mode. Generated script ready for execution.', 'info');
        showProgressBar('Simulating Download Progress...');
        
        let simPercent = 0;
        const simInterval = setInterval(() => {
            simPercent += 20;
            updateProgressBar(simPercent, '14.8 MiB/s', `00:0${Math.max(0, Math.ceil((100 - simPercent)/25))}`);
            if (simPercent >= 100) {
                clearInterval(simInterval);
                finishProgressBar(true);
            }
        }, 350);

        setTimeout(() => {
            if (activeTabId === 'tab-yt-tags') {
                const sampleTags = ['gaming', 'clips', 'streamer', 'highlight', 'viral', 'podcast', 'yt-dlp'];
                const sampleDesc = 'Official video clip metadata extracted successfully.\nContains tags, title parameters, and transcript timestamps.';
                renderTagCloud(sampleTags, sampleDesc);
                logToConsole('[Tags] Extracted 7 tags and video description.', 'success');
            } else if (activeTabId === 'tab-hdd-mirror') {
                logToConsole('[Robocopy] Syncing ./downloads -> ./backup', 'info');
                logToConsole('[Robocopy] Summary: 0 New Files, 0 Extra Files. HDD Mirror Complete.', 'success');
            } else {
                logToConsole(`[Output] Output file target configured. File will be written to target directory.`, 'success');
            }
        }, 1200);
    }

    let rawTranscriptData = '';
    let lastResultsTitle = 'video';
    let lastResultsMode = 'metadata';

    function formatCompactViews(num) {
        const n = Number(num);
        if (!Number.isFinite(n) || n <= 0) return '';
        if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B views`;
        if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M views`;
        if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K views`;
        return `${n.toLocaleString()} views`;
    }

    function renderMetadataTagPills(container, tags, emptyMsg) {
        if (!container) return;
        container.innerHTML = '';
        if (Array.isArray(tags) && tags.length > 0) {
            tags.forEach(tag => {
                const pill = document.createElement('span');
                pill.className = 'tag-pill';
                pill.textContent = `#${tag}`;
                pill.onclick = () => {
                    if (navigator.clipboard) navigator.clipboard.writeText(tag);
                    logToConsole(`[Clipboard] Copied tag: #${tag}`, 'info');
                };
                container.appendChild(pill);
            });
        } else {
            container.innerHTML = `<span class="text-muted" style="color:var(--text-muted);font-size:0.85rem;">${escapeHtml(emptyMsg)}</span>`;
        }
    }

    let lastChannelMetadata = null;

    window.loadChannelVideoIntoAnalyzer = function(videoUrl, targetMode = 'tags') {
        const tagsInput = document.getElementById('tags-url');
        if (!tagsInput || !videoUrl) return;
        tagsInput.value = videoUrl;
        embedVideoPlayer(videoUrl, 'auto');
        updateTranscriptPlatformUI();
        updateGeneratedCommand();
        if (targetMode === 'transcript') {
            selectAnalysisMode('transcript');
            logToConsole(`[Channel] Loaded video into AI Speech Transcript — click "Generate AI Transcript" to transcribe!`, 'info');
        } else {
            selectAnalysisMode('tags');
            window.fetchFullMetadataForUrl(videoUrl, { explicit: true });
        }
    };

    function renderExtractedMetadataResult(data) {
        const meta = data?.metadata || {};
        const {
            is_channel = false,
            video_tags = [],
            channel_tags = [],
            description = '',
            channel = '',
            title = '',
            handle = '',
            channel_id = '',
            channel_url = '',
            avatar = '',
            subscriber_count = '',
            view_count = null,
            view_count_text = '',
            video_count_text = '',
            joined_date = '',
            country = '',
            links = [],
            categories = [],
            has_studio_channel_tags = true,
            recent_videos = [],
            duration_string = ''
        } = meta;

        const resultsCard = document.getElementById('extracted-results-card') || extractedMetaCard;
        const resultsTitle = document.getElementById('results-card-title');
        const resultsIcon = document.getElementById('results-card-icon');
        const channelProfile = document.getElementById('results-channel-profile');
        const metaPills = document.getElementById('results-meta-pills');
        const videoBlock = document.getElementById('results-video-tags-block');
        const channelBlock = document.getElementById('results-channel-tags-block');
        const videoTagsTitle = document.getElementById('results-video-tags-title');
        const channelTagsTitle = document.getElementById('results-channel-tags-title');
        const channelTagsNote = document.getElementById('results-channel-tags-note');
        const videoTagsCloud = document.getElementById('results-video-tags-cloud') || tagsCloudContainer;
        const channelTagsCloud = document.getElementById('results-channel-tags-cloud');
        const bodyHeaderTitle = document.getElementById('results-body-header-title');
        const noticeBanner = document.getElementById('results-notice-banner');
        const searchRow = document.getElementById('transcript-search-row');
        const speakersBar = document.getElementById('transcript-speakers-bar');
        const recentVideosBlock = document.getElementById('results-recent-videos-block');
        const recentVideosList = document.getElementById('results-recent-videos-list');
        const textBox = document.getElementById('results-text-box') || descriptionBoxContainer;

        lastResultsMode = is_channel ? 'channel' : 'metadata';
        lastResultsTitle = title || 'video';
        lastChannelMetadata = is_channel ? meta : null;
        rawTranscriptData = description || '';

        if (resultsTitle) resultsTitle.textContent = title || (is_channel ? 'YouTube Channel Info & Tags' : 'Extracted Video Tags & Metadata');
        if (resultsIcon) resultsIcon.className = is_channel ? 'fa-brands fa-youtube results-icon yt-channel-icon' : 'fa-solid fa-tags results-icon';
        if (videoBlock) videoBlock.style.display = 'flex';
        if (channelBlock) channelBlock.style.display = 'flex';
        if (searchRow) searchRow.classList.add('hidden');
        if (speakersBar) speakersBar.classList.add('hidden');
        if (noticeBanner) noticeBanner.classList.add('hidden');

        if (is_channel) {
            if (channelProfile) {
                const linksHtml = Array.isArray(links) && links.length > 0
                    ? `<div class="channel-links-row">${links.map(l => `<a class="channel-link-chip" href="${escapeHtml(l.url)}" target="_blank" rel="noopener"><i class="fa-solid fa-link"></i> ${escapeHtml(l.title)}</a>`).join('')}</div>`
                    : '';
                channelProfile.innerHTML = `
                    <div class="channel-profile-main">
                        ${avatar ? `<img class="channel-profile-avatar" src="${escapeHtml(avatar)}" alt="${escapeHtml(title)}" referrerpolicy="no-referrer">` : `<div class="channel-profile-avatar placeholder"><i class="fa-brands fa-youtube"></i></div>`}
                        <div class="channel-profile-text">
                            <div class="channel-profile-name-row">
                                <strong class="channel-profile-name">${escapeHtml(title)}</strong>
                                ${handle ? `<span class="channel-handle-badge">${escapeHtml(handle)}</span>` : ''}
                                ${channel_url ? `<a class="channel-open-link" href="${escapeHtml(channel_url)}" target="_blank" rel="noopener" title="Open Channel on YouTube"><i class="fa-solid fa-arrow-up-right-from-square"></i> YouTube</a>` : ''}
                            </div>
                            ${linksHtml}
                        </div>
                    </div>
                `;
                channelProfile.classList.remove('hidden');
            }

            if (channelTagsTitle) channelTagsTitle.innerHTML = '<i class="fa-solid fa-layer-group"></i> Channel Tags & Keywords';
            if (videoTagsTitle) videoTagsTitle.innerHTML = '<i class="fa-solid fa-tag"></i> Top Video Tags (From Latest Uploads)';
            if (bodyHeaderTitle) bodyHeaderTitle.innerHTML = '<i class="fa-solid fa-circle-info"></i> Channel About & Description';

            if (channelTagsNote) {
                if (!has_studio_channel_tags) {
                    channelTagsNote.innerHTML = '<i class="fa-solid fa-circle-info"></i> Creator left YouTube Studio channel keywords blank — showing detected categories &amp; top recurring tags.';
                    channelTagsNote.classList.remove('hidden');
                } else {
                    channelTagsNote.classList.add('hidden');
                }
            }

            if (metaPills) {
                const pills = [];
                if (subscriber_count) pills.push(`<span class="meta-stat-pill"><i class="fa-solid fa-users"></i> ${escapeHtml(subscriber_count)}</span>`);
                if (view_count_text) pills.push(`<span class="meta-stat-pill"><i class="fa-regular fa-eye"></i> ${escapeHtml(view_count_text)}</span>`);
                if (video_count_text) pills.push(`<span class="meta-stat-pill"><i class="fa-solid fa-film"></i> ${escapeHtml(video_count_text)}</span>`);
                if (country) pills.push(`<span class="meta-stat-pill"><i class="fa-solid fa-earth-americas"></i> ${escapeHtml(country)}</span>`);
                if (joined_date) pills.push(`<span class="meta-stat-pill"><i class="fa-regular fa-calendar"></i> ${escapeHtml(joined_date)}</span>`);
                if (Array.isArray(categories) && categories.length > 0) {
                    pills.push(`<span class="meta-stat-pill"><i class="fa-solid fa-shapes"></i> ${escapeHtml(categories.join(', '))}</span>`);
                }
                if (channel_id) {
                    pills.push(`<span class="meta-stat-pill clickable" id="pill-copy-channel-id" title="Click to copy YouTube Channel ID"><i class="fa-solid fa-fingerprint"></i> ${escapeHtml(channel_id)}</span>`);
                }
                metaPills.innerHTML = pills.join('');
                metaPills.classList.toggle('hidden', pills.length === 0);
                const idPill = document.getElementById('pill-copy-channel-id');
                if (idPill && channel_id) {
                    idPill.onclick = () => {
                        if (navigator.clipboard) navigator.clipboard.writeText(channel_id);
                        logToConsole(`[Clipboard] Copied Channel ID: ${channel_id}`, 'info');
                    };
                }
            }

            renderMetadataTagPills(channelTagsCloud, channel_tags, 'No channel tags found');
            renderMetadataTagPills(videoTagsCloud, video_tags, 'No public tags set on recent uploads');

            if (recentVideosBlock && recentVideosList) {
                if (Array.isArray(recent_videos) && recent_videos.length > 0) {
                    recentVideosList.innerHTML = '';
                    recent_videos.forEach(v => {
                        const item = document.createElement('div');
                        item.className = 'channel-recent-video-row';
                        const viewsStr = v.views ? formatCompactViews(v.views) : '';
                        const subBits = [viewsStr, v.duration, v.published, typeof v.tagCount === 'number' ? `${v.tagCount} tags` : ''].filter(Boolean).join(' · ');
                        item.innerHTML = `
                            <img class="channel-recent-thumb" src="${escapeHtml(v.thumbnail)}" alt="${escapeHtml(v.title)}" loading="lazy" referrerpolicy="no-referrer">
                            <div class="channel-recent-info">
                                <div class="channel-recent-title">${escapeHtml(v.title)}</div>
                                <div class="channel-recent-meta">${escapeHtml(subBits)}</div>
                            </div>
                            <div class="channel-recent-actions">
                                <button type="button" class="btn-recent-action" title="Extract this video's tags"><i class="fa-solid fa-tags"></i> Tags</button>
                                <button type="button" class="btn-recent-action ai-btn" title="Load this video into AI Speech Transcript"><i class="fa-solid fa-brain"></i> AI</button>
                            </div>
                        `;
                        const [tagsBtn, aiBtn] = item.querySelectorAll('.btn-recent-action');
                        item.onclick = () => window.loadChannelVideoIntoAnalyzer(v.url, 'tags');
                        if (tagsBtn) tagsBtn.onclick = (ev) => { ev.stopPropagation(); window.loadChannelVideoIntoAnalyzer(v.url, 'tags'); };
                        if (aiBtn) aiBtn.onclick = (ev) => { ev.stopPropagation(); window.loadChannelVideoIntoAnalyzer(v.url, 'transcript'); };
                        recentVideosList.appendChild(item);
                    });
                    recentVideosBlock.classList.remove('hidden');
                } else {
                    recentVideosBlock.classList.add('hidden');
                }
            }
        } else {
            if (channelProfile) channelProfile.classList.add('hidden');
            if (channelTagsNote) channelTagsNote.classList.add('hidden');
            if (recentVideosBlock) recentVideosBlock.classList.add('hidden');
            if (videoTagsTitle) videoTagsTitle.innerHTML = '<i class="fa-solid fa-tag"></i> Video Tags';
            if (channelTagsTitle) channelTagsTitle.innerHTML = '<i class="fa-solid fa-layer-group"></i> Channel Tags & Categories';
            if (bodyHeaderTitle) bodyHeaderTitle.innerHTML = '<i class="fa-solid fa-align-left"></i> Video Description';

            if (metaPills) {
                const pills = [];
                if (channel) pills.push(`<span class="meta-stat-pill"><i class="fa-solid fa-tv"></i> ${escapeHtml(channel)}</span>`);
                if (duration_string) pills.push(`<span class="meta-stat-pill"><i class="fa-regular fa-clock"></i> ${escapeHtml(duration_string)}</span>`);
                const vStr = formatCompactViews(view_count);
                if (vStr) pills.push(`<span class="meta-stat-pill"><i class="fa-regular fa-eye"></i> ${escapeHtml(vStr)}</span>`);
                pills.push(`<span class="meta-stat-pill"><i class="fa-solid fa-hashtag"></i> ${video_tags.length} tags</span>`);
                if (data.fallback) pills.push(`<span class="meta-stat-pill warn"><i class="fa-solid fa-triangle-exclamation"></i> Basic fallback (full tags timed out)</span>`);
                metaPills.innerHTML = pills.join('');
                metaPills.classList.toggle('hidden', pills.length === 0);
            }

            renderMetadataTagPills(videoTagsCloud, video_tags, data.fallback ? 'Tags unavailable in oEmbed fallback' : 'No public tags set on this video');
            renderMetadataTagPills(channelTagsCloud, channel_tags.length > 0 ? channel_tags : (channel ? [channel] : []), 'No channel categories');
        }

        if (textBox) {
            textBox.classList.remove('transcript-interactive-container');
            textBox.textContent = description || (is_channel ? 'No channel description provided.' : 'No description provided.');
        }
        if (resultsCard) resultsCard.classList.remove('hidden');
    }

    function renderTagCloud(tagsArr, descText) {
        renderExtractedMetadataResult({
            success: true,
            metadata: { title: 'Sample Video Metadata', video_tags: tagsArr || [], channel_tags: ['Demo'], channel: 'Demo Channel', description: descText || '' }
        });
    }

    let activeSpeakerFilter = 'all';
    let transcriptSegmentsState = [];
    let transcriptSpeakersState = [];
    let customSpeakerNames = {};

    function getSpeakerDisplayName(spkId, fallbackLabel = '') {
        return customSpeakerNames[spkId] || fallbackLabel || `Speaker ${spkId}`;
    }

    function rebuildRawTranscriptFromState() {
        if (!transcriptSegmentsState.length) return;
        rawTranscriptData = transcriptSegmentsState.map(seg => {
            const timePart = seg.end ? `[${seg.start} - ${seg.end}]` : `[${seg.start}]`;
            if (seg.speaker) {
                const name = getSpeakerDisplayName(seg.speaker, seg.speakerLabel);
                return `${timePart} [${name}] ${seg.text}`;
            }
            return `${timePart} ${seg.text}`;
        }).join('\n');
    }

    function filterInteractiveTranscriptRows(query) {
        const textBox = document.getElementById('results-text-box') || descriptionBoxContainer;
        const countEl = document.getElementById('transcript-search-count');
        if (!textBox) return;
        const q = String(query || '').trim().toLowerCase();
        const rows = textBox.querySelectorAll('.transcript-interactive-row, .transcript-plain-line');
        let shown = 0;
        rows.forEach(r => {
            const spkMatch = activeSpeakerFilter === 'all' || r.dataset.speaker === String(activeSpeakerFilter);
            const textMatch = !q || r.textContent.toLowerCase().includes(q);
            const match = spkMatch && textMatch;
            r.style.display = match ? '' : 'none';
            if (match) shown++;
        });
        if (countEl) {
            const isFiltered = Boolean(q || activeSpeakerFilter !== 'all');
            countEl.textContent = isFiltered ? `${shown} / ${rows.length} shown` : `${rows.length} lines`;
        }
    }

    function renderTranscriptSpeakersBar(speakers, totalLines) {
        const bar = document.getElementById('transcript-speakers-bar');
        if (!bar) return;

        if (!Array.isArray(speakers) || speakers.length === 0) {
            bar.classList.add('hidden');
            bar.innerHTML = '';
            return;
        }

        bar.innerHTML = '';

        const allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.className = `speaker-filter-pill speaker-all-pill${activeSpeakerFilter === 'all' ? ' active' : ''}`;
        allBtn.innerHTML = `<span>All</span><span class="speaker-share">${totalLines}</span>`;
        allBtn.onclick = () => {
            activeSpeakerFilter = 'all';
            renderTranscriptSpeakersBar(transcriptSpeakersState, transcriptSegmentsState.length);
            filterInteractiveTranscriptRows(document.getElementById('transcript-search-input')?.value || '');
        };
        bar.appendChild(allBtn);

        speakers.forEach(spk => {
            const spkId = Number(spk.id) || 1;
            const colorIdx = ((spkId - 1) % 6) + 1;
            const displayName = getSpeakerDisplayName(spkId, spk.label);

            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = `speaker-filter-pill speaker-color-${colorIdx}${String(activeSpeakerFilter) === String(spkId) ? ' active' : ''}`;
            pill.title = `Click to filter by ${displayName} · Double-click or click pencil to rename`;

            const dot = document.createElement('span');
            dot.className = 'speaker-dot';

            const nameSpan = document.createElement('span');
            nameSpan.className = 'speaker-pill-name';
            nameSpan.textContent = displayName;

            const shareSpan = document.createElement('span');
            shareSpan.className = 'speaker-share';
            shareSpan.textContent = typeof spk.share === 'number' ? `${spk.share}%` : `${spk.count || ''}`;

            const renameBtn = document.createElement('span');
            renameBtn.className = 'speaker-rename-btn';
            renameBtn.title = `Rename ${displayName}`;
            renameBtn.innerHTML = '<i class="fa-solid fa-pen"></i>';

            const handleRename = (ev) => {
                if (ev) ev.stopPropagation();
                const current = getSpeakerDisplayName(spkId, spk.label);
                const nextName = window.prompt(`Rename ${current} (updates transcript, copy & .txt export):`, current);
                if (nextName && nextName.trim()) {
                    const cleaned = nextName.trim().slice(0, 32);
                    customSpeakerNames[spkId] = cleaned;
                    document.querySelectorAll(`[data-speaker-badge="${spkId}"] .speaker-name-text`).forEach(el => {
                        el.textContent = cleaned;
                    });
                    rebuildRawTranscriptFromState();
                    renderTranscriptSpeakersBar(transcriptSpeakersState, transcriptSegmentsState.length);
                    logToConsole(`[Speakers] Renamed Speaker ${spkId} → "${cleaned}"`, 'info');
                }
            };

            renameBtn.onclick = handleRename;
            pill.ondblclick = handleRename;
            pill.onclick = () => {
                activeSpeakerFilter = (String(activeSpeakerFilter) === String(spkId)) ? 'all' : String(spkId);
                renderTranscriptSpeakersBar(transcriptSpeakersState, transcriptSegmentsState.length);
                filterInteractiveTranscriptRows(document.getElementById('transcript-search-input')?.value || '');
            };

            pill.appendChild(dot);
            pill.appendChild(nameSpan);
            pill.appendChild(shareSpan);
            pill.appendChild(renameBtn);
            bar.appendChild(pill);
        });

        bar.classList.remove('hidden');
    }

    function renderInteractiveTranscript(rawText, opts = {}) {
        const textBox = document.getElementById('results-text-box') || descriptionBoxContainer;
        if (!textBox) return;

        lastResultsMode = 'transcript';
        const tagsTitle = document.getElementById('results-card-title')?.textContent || 'transcript';
        lastResultsTitle = document.getElementById('thumb-title')?.value.trim() || document.getElementById('section-title')?.value.trim() || tagsTitle;
        rawTranscriptData = rawText || '';
        activeSpeakerFilter = 'all';
        customSpeakerNames = {};
        textBox.innerHTML = '';
        textBox.classList.add('transcript-interactive-container');

        const showSpeakerColors = opts.showSpeakerColors !== false;
        let parsedSegments = [];

        if (Array.isArray(opts.segments) && opts.segments.length > 0) {
            parsedSegments = opts.segments.map(s => ({
                start: s.start || '00:00',
                end: s.end || '',
                startSec: typeof s.startSec === 'number' ? s.startSec : parseTimestampToSeconds(s.start || '00:00'),
                speaker: showSpeakerColors ? (Number(s.speaker) || 1) : 0,
                speakerLabel: s.speakerLabel || `Speaker ${Number(s.speaker) || 1}`,
                text: s.text || ''
            }));
        } else {
            const lines = (rawText || '').split(/[\r\n]+/);
            const speakerLabelToId = new Map();
            let nextSpkId = 1;
            lines.forEach(line => {
                const trimmed = line.trim();
                if (!trimmed) return;
                const match = trimmed.match(/^\[([0-9:]+)(?:\s*-\s*([0-9:]+))?\]\s*(?:\[([^\]]+)\]\s*)?(.*)$/);
                if (match) {
                    const startStr = match[1];
                    const endStr = match[2] || '';
                    const spkRaw = (match[3] || '').trim();
                    const text = match[4] || '';
                    let spkId = 0;
                    let spkLabel = '';
                    if (showSpeakerColors && spkRaw) {
                        const numMatch = spkRaw.match(/^Speaker\s+(\d+)$/i);
                        if (numMatch) {
                            spkId = parseInt(numMatch[1], 10) || 1;
                            spkLabel = `Speaker ${spkId}`;
                        } else {
                            const key = spkRaw.toLowerCase();
                            if (!speakerLabelToId.has(key)) speakerLabelToId.set(key, nextSpkId++);
                            spkId = speakerLabelToId.get(key);
                            spkLabel = spkRaw;
                        }
                    }
                    parsedSegments.push({
                        start: startStr,
                        end: endStr,
                        startSec: parseTimestampToSeconds(startStr),
                        speaker: spkId,
                        speakerLabel: spkLabel,
                        text
                    });
                } else {
                    parsedSegments.push({ plain: trimmed });
                }
            });
        }

        // Build speaker stats if not already provided
        let speakersList = Array.isArray(opts.speakers) ? opts.speakers : [];
        if (showSpeakerColors && speakersList.length === 0) {
            const counts = new Map();
            parsedSegments.forEach(s => {
                if (s.speaker) {
                    if (!counts.has(s.speaker)) counts.set(s.speaker, { id: s.speaker, label: s.speakerLabel || `Speaker ${s.speaker}`, count: 0 });
                    counts.get(s.speaker).count += 1;
                }
            });
            const totalSpkLines = Array.from(counts.values()).reduce((acc, v) => acc + v.count, 0) || 1;
            speakersList = Array.from(counts.values())
                .sort((a, b) => a.id - b.id)
                .map(v => ({ ...v, share: Math.round((v.count / totalSpkLines) * 100) }));
        }

        transcriptSegmentsState = parsedSegments.filter(s => !s.plain);
        transcriptSpeakersState = showSpeakerColors ? speakersList : [];

        let hasTimestamps = false;
        const fragment = document.createDocumentFragment();

        parsedSegments.forEach(item => {
            if (item.plain) {
                const plainRow = document.createElement('div');
                plainRow.className = 'transcript-plain-line';
                plainRow.textContent = item.plain;
                fragment.appendChild(plainRow);
                return;
            }

            hasTimestamps = true;
            const spkId = showSpeakerColors ? (Number(item.speaker) || 0) : 0;
            const colorIdx = spkId > 0 ? (((spkId - 1) % 6) + 1) : 0;

            const row = document.createElement('div');
            row.className = colorIdx > 0 ? `transcript-interactive-row speaker-${colorIdx}` : 'transcript-interactive-row';
            if (spkId > 0) row.dataset.speaker = String(spkId);

            const timeBtn = document.createElement('button');
            timeBtn.type = 'button';
            timeBtn.className = 'transcript-time-chip';
            timeBtn.title = `Jump player to ${item.start}`;
            timeBtn.innerHTML = `<i class="fa-solid fa-play"></i> <span>${escapeHtml(item.start)}${item.end ? ' - ' + escapeHtml(item.end) : ''}</span>`;
            timeBtn.onclick = () => jumpToPlayerTimestamp(item.startSec, item.start, row);
            row.appendChild(timeBtn);

            if (spkId > 0) {
                const spkBadge = document.createElement('span');
                spkBadge.className = `transcript-speaker-badge speaker-badge-${colorIdx}`;
                spkBadge.setAttribute('data-speaker-badge', String(spkId));
                spkBadge.innerHTML = `<span class="speaker-dot"></span><span class="speaker-name-text">${escapeHtml(getSpeakerDisplayName(spkId, item.speakerLabel))}</span>`;
                row.appendChild(spkBadge);
            }

            const textSpan = document.createElement('span');
            textSpan.className = 'transcript-text-content';
            textSpan.textContent = item.text;
            row.appendChild(textSpan);

            fragment.appendChild(row);
        });

        textBox.appendChild(fragment);
        if (!hasTimestamps) {
            textBox.classList.remove('transcript-interactive-container');
        }

        renderTranscriptSpeakersBar(transcriptSpeakersState, transcriptSegmentsState.length);

        const searchRow = document.getElementById('transcript-search-row');
        const searchInput = document.getElementById('transcript-search-input');
        if (searchRow && searchInput) {
            searchRow.classList.remove('hidden');
            searchInput.value = '';
            searchInput.oninput = () => filterInteractiveTranscriptRows(searchInput.value);
            filterInteractiveTranscriptRows('');
        }
    }

    window.closeExtractedResults = function() {
        const card = document.getElementById('extracted-results-card');
        if (card) card.classList.add('hidden');
    };

    window.copyExtractedCategory = function(category) {
        let textToCopy = '';
        if (category === 'video-tags') {
            textToCopy = Array.from(document.querySelectorAll('#results-video-tags-cloud .tag-pill')).map(p => p.textContent).join(', ');
            logToConsole('[Clipboard] Copied Video Tags to clipboard!', 'success');
        } else if (category === 'channel-tags') {
            textToCopy = Array.from(document.querySelectorAll('#results-channel-tags-cloud .tag-pill')).map(p => p.textContent).join(', ');
            logToConsole('[Clipboard] Copied Channel Tags to clipboard!', 'success');
        } else if (category === 'description') {
            textToCopy = rawTranscriptData || document.getElementById('results-text-box')?.innerText || '';
            logToConsole(`[Clipboard] Copied ${lastResultsMode === 'transcript' ? 'Transcript' : 'Description'} to clipboard!`, 'success');
        } else if (category === 'all') {
            if (lastResultsMode === 'transcript') {
                textToCopy = rawTranscriptData || document.getElementById('results-text-box')?.innerText || '';
                logToConsole('[Clipboard] Copied Full Transcript to clipboard!', 'success');
            } else if (lastResultsMode === 'channel' && lastChannelMetadata) {
                const m = lastChannelMetadata;
                const vTags = Array.from(document.querySelectorAll('#results-video-tags-cloud .tag-pill')).map(p => p.textContent).join(', ');
                const cTags = Array.from(document.querySelectorAll('#results-channel-tags-cloud .tag-pill')).map(p => p.textContent).join(', ');
                const statsLine = [m.subscriber_count, m.view_count_text, m.video_count_text, m.country, m.joined_date].filter(Boolean).join(' | ');
                const linksText = (m.links || []).map(l => `${l.title}: ${l.url}`).join('\n');
                textToCopy = `CHANNEL: ${m.title}${m.handle ? ` (${m.handle})` : ''}\nURL: ${m.channel_url || ''}\nCHANNEL ID: ${m.channel_id || ''}\nSTATS: ${statsLine}\n\nCHANNEL TAGS:\n${cTags || 'None'}\n\nTOP RECENT UPLOAD TAGS:\n${vTags || 'None'}\n\nDESCRIPTION:\n${rawTranscriptData || ''}${linksText ? `\n\nLINKS:\n${linksText}` : ''}`;
                logToConsole('[Clipboard] Copied Full Channel Info & Tags to clipboard!', 'success');
            } else {
                const vTags = Array.from(document.querySelectorAll('#results-video-tags-cloud .tag-pill')).map(p => p.textContent).join(', ');
                const cTags = Array.from(document.querySelectorAll('#results-channel-tags-cloud .tag-pill')).map(p => p.textContent).join(', ');
                const desc = rawTranscriptData || document.getElementById('results-text-box')?.innerText || '';
                textToCopy = `TITLE: ${lastResultsTitle}\n\nVIDEO TAGS:\n${vTags || 'None'}\n\nCHANNEL TAGS:\n${cTags || 'None'}\n\nDESCRIPTION:\n${desc}`;
                logToConsole('[Clipboard] Copied All Metadata to clipboard!', 'success');
            }
        }

        if (textToCopy && navigator.clipboard) {
            navigator.clipboard.writeText(textToCopy).catch(() => {});
        }
    };

    window.downloadExtractedMetaFile = function() {
        const descOrSub = rawTranscriptData || document.getElementById('results-text-box')?.innerText || '';
        const vTags = Array.from(document.querySelectorAll('#results-video-tags-cloud .tag-pill')).map(p => p.textContent).join(', ');
        const cTags = Array.from(document.querySelectorAll('#results-channel-tags-cloud .tag-pill')).map(p => p.textContent).join(', ');

        if (!vTags && !cTags && !descOrSub) {
            logToConsole('[Warning] Nothing extracted to download yet.', 'system');
            return;
        }

        const safeName = sanitizeFilename(lastResultsTitle || 'video') || 'video';
        let content = '';
        let filename = '';
        if (lastResultsMode === 'transcript') {
            content = descOrSub;
            filename = `${safeName}_transcript.txt`;
        } else if (lastResultsMode === 'channel' && lastChannelMetadata) {
            const m = lastChannelMetadata;
            const statsLine = [m.subscriber_count, m.view_count_text, m.video_count_text, m.country, m.joined_date].filter(Boolean).join(' | ');
            const linksText = (m.links || []).map(l => `${l.title}: ${l.url}`).join('\n');
            content = `=== YOUTUBE CHANNEL ===\n${m.title}${m.handle ? ` (${m.handle})` : ''}\nURL: ${m.channel_url || ''}\nChannel ID: ${m.channel_id || ''}\nStats: ${statsLine}\n\n=== CHANNEL TAGS ===\n${cTags || 'None'}\n\n=== TOP RECENT UPLOAD TAGS ===\n${vTags || 'None'}\n\n=== CHANNEL DESCRIPTION ===\n${descOrSub}${linksText ? `\n\n=== CHANNEL LINKS ===\n${linksText}` : ''}`;
            filename = `${safeName}_channel_tags.txt`;
        } else {
            content = `=== TITLE ===\n${lastResultsTitle}\n\n=== VIDEO TAGS ===\n${vTags || 'None'}\n\n=== CHANNEL TAGS ===\n${cTags || 'None'}\n\n=== VIDEO DESCRIPTION ===\n${descOrSub}`;
            filename = `${safeName}_metadata_tags.txt`;
        }

        const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        triggerFileDownload(url, filename, { revokeMs: 60000, showReadyBar: true });
        logToConsole(`[Downloaded] Saved "${filename}"!`, 'success');
    };

    window.browseFolderForInput = async function(inputId) {
        const inputElem = document.getElementById(inputId);
        if (!inputElem) return;

        logToConsole('[System] Opening Windows Folder Browser dialog...', 'system');

        // 1. Try native Windows folder dialog via backend API
        try {
            const response = await fetch('/api/select-folder', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
            });

            if (response.ok) {
                const data = await response.json();
                if (data.success && data.folderPath) {
                    let selectedFolder = data.folderPath;
                    let currentVal = inputElem.value.trim();

                    // If target input currently contains filename templates (e.g. %(title)s_%(height)sp.%(ext)s), preserve template!
                    if (currentVal.includes('%(title)s')) {
                        const filenamePart = currentVal.includes('\\') ? currentVal.substring(currentVal.lastIndexOf('\\') + 1) : '%(title)s.mp4';
                        selectedFolder = `${selectedFolder}\\${filenamePart}`;
                    } else if (currentVal.endsWith('.mp4') && !selectedFolder.endsWith('.mp4')) {
                        const filenamePart = currentVal.includes('\\') ? currentVal.substring(currentVal.lastIndexOf('\\') + 1) : 'clip.mp4';
                        selectedFolder = `${selectedFolder}\\${filenamePart}`;
                    }

                    inputElem.value = selectedFolder;
                    inputElem.dispatchEvent(new Event('input'));
                    updateGeneratedCommand();
                    logToConsole(`[Folder Selected] Destination path set to: "${selectedFolder}"`, 'success');
                    return;
                }
            }
        } catch (err) {}

        // 2. Browser showDirectoryPicker API Fallback
        if (window.showDirectoryPicker) {
            try {
                const dirHandle = await window.showDirectoryPicker();
                if (dirHandle && dirHandle.name) {
                    let folderPath = `downloads/${dirHandle.name}`;
                    let currentVal = inputElem.value.trim();

                    if (currentVal.includes('%(title)s')) {
                        const filenamePart = currentVal.includes('\\') || currentVal.includes('/') ? currentVal.substring(Math.max(currentVal.lastIndexOf('\\'), currentVal.lastIndexOf('/')) + 1) : '%(title)s.mp4';
                        folderPath = `${folderPath}/${filenamePart}`;
                    } else if (currentVal.endsWith('.mp4')) {
                        const filenamePart = currentVal.includes('\\') || currentVal.includes('/') ? currentVal.substring(Math.max(currentVal.lastIndexOf('\\'), currentVal.lastIndexOf('/')) + 1) : 'clip.mp4';
                        folderPath = `${folderPath}/${filenamePart}`;
                    }

                    inputElem.value = folderPath;
                    inputElem.dispatchEvent(new Event('input'));
                    updateGeneratedCommand();
                    logToConsole(`[Folder Selected] Target folder set to: "${dirHandle.name}"`, 'success');
                    return;
                }
            } catch (e) {
                if (e.name !== 'AbortError') {
                    logToConsole('[Notice] Browsers block selecting root "Desktop" for security on web apps. Please select or create a subfolder inside Desktop (e.g. a "Clips" folder) or use default "downloads/".', 'info');
                }
            }
        }
    };

    window.browseFileForInput = async function(inputId, nameInputId) {
        const inputElem = document.getElementById(inputId);
        if (!inputElem) return;

        logToConsole('[System] Opening Windows File Browser dialog...', 'system');

        // 1. Try native Windows file dialog via backend API
        try {
            const response = await fetch('/api/select-file', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
            });

            if (response.ok) {
                const data = await response.json();
                if (data.success && data.filePath) {
                    inputElem.value = data.filePath;
                    inputElem.dispatchEvent(new Event('input'));
                    if (nameInputId) {
                        const nameElem = document.getElementById(nameInputId);
                        if (nameElem) {
                            const baseName = data.filePath.split(/[\\/]/).pop().replace(/\.[^/.]+$/, '');
                            nameElem.value = sanitizeFilename(baseName) || 'converted_clip';
                            nameElem.dispatchEvent(new Event('input'));
                        }
                    }
                    updateGeneratedCommand();
                    logToConsole(`[File Selected] Input media file set to: "${data.filePath}"`, 'success');
                    return;
                }
            }
        } catch (err) {}

        // 2. Browser file input fallback
        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'video/*,.mkv,.mov,.avi,.webm,.flv,.mp4';
        fileInput.onchange = (e) => {
            const file = e.target.files[0];
            if (file) {
                inputElem.value = file.name;
                inputElem.dispatchEvent(new Event('input'));
                if (nameInputId) {
                    const nameElem = document.getElementById(nameInputId);
                    if (nameElem) {
                        const baseName = file.name.replace(/\.[^/.]+$/, '');
                        nameElem.value = sanitizeFilename(baseName) || 'converted_clip';
                        nameElem.dispatchEvent(new Event('input'));
                    }
                }
                updateGeneratedCommand();
                logToConsole(`[File Selected] Selected local file: "${file.name}"`, 'info');
            }
        };
        fileInput.click();
    };

    window.downloadThumbnailImage = async function() {
        const chosenFormat = document.getElementById('thumb-format')?.value === 'png' ? 'png' : 'jpg';
        const timeVal = document.getElementById('thumb-timestamp')?.value.trim() || '';
        const isDefaultZero = !timeVal || timeVal === '0' || timeVal === '00:00:00' || timeVal === '0:00' || timeVal === '00:00';

        // 1. If timestamp box is blank or 00:00:00, download the official 1080p cover directly
        if (isDefaultZero) {
            return downloadDefaultCoverThumbnail();
        }

        // 2. If we ALREADY have a captured frame in memory for this EXACT requested timestamp + format, download it immediately
        if (lastCapturedThumbData && lastCapturedThumbData.thumbnailUrl && lastCapturedThumbData.isFrame && lastCapturedThumbData.timestamp === timeVal && (!lastCapturedThumbData.ext || lastCapturedThumbData.ext === chosenFormat)) {
            return downloadCapturedThumbnail();
        }

        // 3. Otherwise, extract frame (updating preview) and download if a real frame succeeded
        if (!inFlightThumbCapture) {
            logToConsole(`[Thumbnail] Capturing exact frame at ${timeVal} (${chosenFormat.toUpperCase()})...`, 'system');
        }
        await captureThumbnailFromPlayer(timeVal);
        if (lastCapturedThumbData && lastCapturedThumbData.thumbnailUrl && lastCapturedThumbData.isFrame) {
            return downloadCapturedThumbnail();
        }
        logToConsole('[Thumbnail Warning] Custom timestamp frame was blocked on YouTube cloud IP — click "Cookies" (top right) to add fresh cookies, or clear timestamp to download the Default Cover (1080p HD).', 'warning');
    };

    window.downloadDefaultCoverThumbnail = async function() {
        const url = document.getElementById('thumb-url')?.value.trim() || getPreferredActiveUrl();

        const titleVal = document.getElementById('thumb-title')?.value.trim() || document.getElementById('section-title')?.value.trim() || 'video';
        const cleanName = sanitizeFilename(titleVal) || 'video';
        const filename = `${cleanName}_default_cover_1080p.jpg`;

        if (!url) {
            logToConsole('[Thumbnail] Please enter or paste a video link first.', 'error');
            return;
        }

        const ytId = extractYtId(url);
        if (ytId) {
            const coverUrls = [
                `https://img.youtube.com/vi/${ytId}/maxresdefault.jpg`,
                `https://img.youtube.com/vi/${ytId}/hq720.jpg`,
                `https://img.youtube.com/vi/${ytId}/sddefault.jpg`,
                `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`
            ];
            logToConsole(`[Thumbnail] Downloading highest available official cover for ${ytId}...`, 'system');
            try {
                let res = null;
                for (const cu of coverUrls) {
                    const candidate = await fetch(cu);
                    if (candidate.ok) {
                        res = candidate;
                        break;
                    }
                }
                if (!res) throw new Error('No YouTube cover image returned HTTP 200');
                const blob = await res.blob();
                const blobUrl = URL.createObjectURL(blob);
                triggerFileDownload(blobUrl, filename, { revokeMs: 60000, showReadyBar: true });
                logToConsole(`[Thumbnail Downloaded] Saved official cover "${filename}" (${Math.round(blob.size / 1024)} KB)!`, 'success');
                return;
            } catch (e) {
                triggerFileDownload(coverUrls[0], filename, { showReadyBar: false, newTab: true });
                logToConsole(`[Thumbnail] Direct download initiated for default cover.`, 'info');
                return;
            }
        }

        // For Twitch / Kick, fetch official cover at 00:00:00
        try {
            logToConsole(`[Thumbnail] Fetching official high-resolution default cover for ${url}...`, 'system');
            const res = await fetch('/api/fetch-thumbnail', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url, timestamp: '00:00:00', title: titleVal })
            });
            const data = await res.json();
            if (data && data.thumbnailUrl) {
                const imgRes = await fetch(data.thumbnailUrl);
                const blob = await imgRes.blob();
                const blobUrl = URL.createObjectURL(blob);
                const outName = data.filename || filename;
                triggerFileDownload(blobUrl, outName, { revokeMs: 60000, showReadyBar: true });
                logToConsole(`[Thumbnail Downloaded] Saved official high-resolution default cover "${outName}"!`, 'success');
            } else {
                throw new Error(data?.error || 'Failed to fetch default cover');
            }
        } catch (e) {
            logToConsole(`[Thumbnail Error] ${e.message}`, 'error');
        }
    };

    window.resetThumbnailToDefaultCover = function() {
        const thumbTime = document.getElementById('thumb-timestamp');
        if (thumbTime) {
            thumbTime.value = '';
            thumbTime.dispatchEvent(new Event('input'));
        }

        const url = document.getElementById('thumb-url')?.value.trim() || getPreferredActiveUrl();

        const titleVal = document.getElementById('thumb-title')?.value.trim() || document.getElementById('section-title')?.value.trim() || 'video';
        const ytId = extractYtId(url);
        if (ytId) {
            const maxRes = `https://img.youtube.com/vi/${ytId}/maxresdefault.jpg`;
            const thumbImg = document.getElementById('thumb-preview-img');
            if (thumbImg) {
                applyYouTubeCoverFallback(thumbImg, ytId, (next) => {
                    if (lastCapturedThumbData) {
                        lastCapturedThumbData.thumbnailUrl = next;
                        lastCapturedThumbData.downloadUrl = next;
                    }
                });
                thumbImg.src = maxRes;
            }
            const thumbCap = document.getElementById('thumb-preview-caption');
            if (thumbCap) thumbCap.textContent = 'Official 1080p Cover';
            const thumbCard = document.getElementById('thumbnail-preview-card');
            if (thumbCard) thumbCard.classList.remove('hidden');

            lastCapturedThumbData = {
                success: true,
                platform: 'youtube',
                isFrame: false,
                thumbnailUrl: maxRes,
                downloadUrl: maxRes,
                timestamp: '00:00:00',
                filename: `${sanitizeFilename(titleVal) || ytId}_default_cover_1080p.jpg`
            };
            logToConsole('[Thumbnail] Reverted to official high-resolution default cover.', 'success');
            updateActionBtnForTab();
            updateGeneratedCommand();
            return;
        }

        if (url) {
            fetch('/api/fetch-thumbnail', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url, timestamp: '00:00:00', title: titleVal })
            }).then(r => r.json()).then(data => {
                if (data && data.thumbnailUrl) {
                    lastCapturedThumbData = data;
                    const thumbImg = document.getElementById('thumb-preview-img');
                    if (thumbImg) thumbImg.src = data.thumbnailUrl;
                    const thumbCap = document.getElementById('thumb-preview-caption');
                    if (thumbCap) thumbCap.textContent = `Official Cover (${data.qualityLabel || 'HD'})`;
                    const thumbCard = document.getElementById('thumbnail-preview-card');
                    if (thumbCard) thumbCard.classList.remove('hidden');
                    updateActionBtnForTab();
                    logToConsole('[Thumbnail] Reverted to official high-resolution default cover.', 'success');
                }
            }).catch(() => {});
        }
    };

    window.updateRobocopyMode = function(mode) {
        const flagsElem = document.getElementById('robocopy-flags-display');
        const hintElem = document.getElementById('robocopy-hint-display');
        if (mode === 'mirror') {
            if (flagsElem) flagsElem.textContent = '/MIR /R:1 /W:1 /NFL /NDL /NJH /NJS';
            if (hintElem) hintElem.innerHTML = '<span style="color:#ef4444;font-weight:600;"><i class="fa-solid fa-triangle-exclamation"></i> Warning:</span> Mirrors source exactly. Any files on your HDD destination not present in source will be permanently deleted.';
        } else {
            if (flagsElem) flagsElem.textContent = '/E /XO /R:1 /W:1 /NFL /NDL /NJH /NJS';
            if (hintElem) hintElem.innerHTML = '🛡️ Copies subdirectories and newer files without deleting any existing files on your external drive.';
        }
        updateGeneratedCommand();
    };

    // --- YouTube Cookie Manager ---
    window.openCookieModal = async function() {
        const modal = document.getElementById('cookie-modal-overlay');
        if (modal) modal.classList.remove('hidden');
        await updateCookieStatus();
    };

    window.closeCookieModal = function() {
        const modal = document.getElementById('cookie-modal-overlay');
        if (modal) modal.classList.add('hidden');
    };

    window.updateCookieStatus = async function() {
        try {
            const res = await fetch('/api/cookies-status');
            const data = await res.json();
            const navLabel = document.getElementById('nav-cookie-status-text');
            const navBtn = document.getElementById('btn-open-cookie-modal');
            const modalStatus = document.getElementById('modal-cookie-status-text');
            const modalBytes = document.getElementById('modal-cookie-bytes');

            if (data && data.success) {
                if (data.disabled) {
                    if (navLabel) navLabel.textContent = 'Cookies Off';
                    if (navBtn) { navBtn.className = 'cookie-status-btn inactive'; }
                    if (modalStatus) modalStatus.innerHTML = '<span style="color: #f59e0b;">Disabled / Cleared</span>';
                    if (modalBytes) modalBytes.textContent = '0 bytes';
                } else if (data.hasCookies && data.rejected) {
                    if (navLabel) navLabel.textContent = 'Cookies Expired';
                    if (navBtn) { navBtn.className = 'cookie-status-btn inactive'; }
                    if (modalStatus) modalStatus.innerHTML = `<span style="color: #ef4444;">Rejected by YouTube (${data.lineCount || 'multiple'} cookies need refresh)</span>`;
                    if (modalBytes) modalBytes.textContent = `${(data.size / 1024).toFixed(1)} KB`;
                } else if (data.hasCookies) {
                    if (navLabel) navLabel.textContent = 'Cookies Active';
                    if (navBtn) { navBtn.className = 'cookie-status-btn active'; }
                    if (modalStatus) modalStatus.innerHTML = `<span style="color: #22c55e;">Active (${data.lineCount || 'multiple'} cookies loaded)</span>`;
                    if (modalBytes) modalBytes.textContent = `${(data.size / 1024).toFixed(1)} KB`;
                } else {
                    if (navLabel) navLabel.textContent = 'Add Cookies';
                    if (navBtn) { navBtn.className = 'cookie-status-btn'; }
                    if (modalStatus) modalStatus.innerHTML = '<span style="color: var(--text-muted);">None Configured</span>';
                    if (modalBytes) modalBytes.textContent = '0 bytes';
                }
            }
        } catch (e) {
            console.warn('Could not check cookie status:', e);
        }
    };

    window.saveCookiesToServer = async function() {
        const input = document.getElementById('modal-cookie-input');
        const text = input ? input.value.trim() : '';
        if (!text || text.length < 10) {
            logToConsole('[Cookies] Please paste valid Netscape cookie text into the box.', 'warning');
            return;
        }

        const btn = document.getElementById('btn-save-cookies');
        const origText = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
        }

        try {
            const res = await fetch('/api/upload-cookies', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cookies: text })
            });
            const data = await res.json();
            if (data && data.success) {
                logToConsole(`[Cookies] ${data.message}! YouTube authentication updated.`, 'success');
                if (input) input.value = '';
                await updateCookieStatus();
                closeCookieModal();
            } else {
                throw new Error(data?.error || 'Failed saving cookies');
            }
        } catch (err) {
            logToConsole(`[Cookies Error] ${err.message}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = origText;
            }
        }
    };

    window.clearCookiesOnServer = async function() {
        const btn = document.getElementById('btn-clear-cookies');
        const origText = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Clearing...';
        }

        try {
            const res = await fetch('/api/upload-cookies', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'clear' })
            });
            const data = await res.json();
            if (data && data.success) {
                logToConsole('[Cookies] Cookies disabled and cleared from server.', 'info');
                await updateCookieStatus();
                closeCookieModal();
            }
        } catch (err) {
            logToConsole(`[Cookies Error] ${err.message}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = origText;
            }
        }
    };

    // --- GPU Hardware Encoder Pill & Toggle ---
    function updateGpuStatusUI() {
        const btn = document.getElementById('btn-gpu-toggle');
        const txt = document.getElementById('nav-gpu-status-text');
        const stageChip = document.getElementById('stage-gpu-chip');
        if (!btn || !txt) return;

        btn.classList.remove('gpu-active', 'gpu-muted');
        if (serverGpuInfo.available && gpuEncodingPreferred) {
            btn.classList.add('gpu-active');
            txt.textContent = serverGpuInfo.shortLabel || 'GPU Ready';
            btn.title = `${serverGpuInfo.label} (${serverGpuInfo.codec}) active for Exact Cuts, 9:16 Vertical & MP4 Converter. Click to switch to CPU.`;
            if (stageChip) stageChip.innerHTML = `<i class="fa-solid fa-microchip" style="color:#22d3ee;"></i> ${escapeHtml(serverGpuInfo.label)} Active`;
        } else if (serverGpuInfo.available && !gpuEncodingPreferred) {
            btn.classList.add('gpu-muted');
            txt.textContent = 'CPU (GPU Off)';
            btn.title = `${serverGpuInfo.label} is available — click to re-enable GPU hardware encoding.`;
            if (stageChip) stageChip.innerHTML = `<i class="fa-solid fa-microchip" style="color:#f59e0b;"></i> CPU x264 (GPU Paused)`;
        } else {
            txt.textContent = 'CPU x264';
            btn.title = 'Using CPU libx264 encoder (cloud/Render fallback — auto-enables NVENC/AMF/QSV on local Windows GPUs).';
            if (stageChip) stageChip.innerHTML = `<i class="fa-solid fa-microchip" style="color:#94a3b8;"></i> CPU x264 Fallback`;
        }
    }

    window.toggleGpuEncodingPreference = function() {
        if (!serverGpuInfo.available) {
            logToConsole('[GPU] No local hardware encoder detected on this host (using CPU libx264). NVENC/AMF/QSV auto-enables on local Windows machines.', 'info');
            return;
        }
        gpuEncodingPreferred = !gpuEncodingPreferred;
        try { localStorage.setItem('ult_use_gpu', gpuEncodingPreferred ? 'true' : 'false'); } catch (e) {}
        updateGpuStatusUI();
        logToConsole(
            gpuEncodingPreferred
                ? `[GPU] Re-enabled ${serverGpuInfo.label} (${serverGpuInfo.codec}) hardware encoding!`
                : `[GPU] Switched to CPU (libx264) encoding. Click the GPU pill anytime to re-enable ${serverGpuInfo.label}.`,
            'success'
        );
    };

    // --- Backend Health Check ---
    let serverIsCloud = false;
    let serverUnslothEnvConfigured = false;
    let serverCloudflareEnvConfigured = false;

    async function checkBackendHealth() {
        try {
            const res = await fetch('/api/health');
            if (res.ok) {
                const data = await res.json().catch(() => ({}));
                isServerConnected = true;
                serverIsCloud = Boolean(data && data.isCloud);
                serverUnslothEnvConfigured = Boolean(data && data.unslothConfigured);
                serverCloudflareEnvConfigured = Boolean(data && data.cloudflareConfigured);
                backendStatusIndicator.className = 'status-indicator online';
                backendStatusText.textContent = 'Backend Online';
                if (data && data.gpuEncoder) {
                    serverGpuInfo = data.gpuEncoder;
                    updateGpuStatusUI();
                }
                updateCookieStatus();
            } else {
                setBackendOffline();
            }
        } catch (e) {
            setBackendOffline();
        }
    }

    function setBackendOffline() {
        isServerConnected = false;
        backendStatusIndicator.className = 'status-indicator offline';
        backendStatusText.textContent = 'Standalone Client';
    }

    // =========================================================================
    // AI IMAGE STUDIO (Local Unsloth & 24/7 Cloudflare Workers AI FLUX.2)
    // =========================================================================
    const AI_REF_MAX_COUNT = 4;
    let aiImageProvider = 'unsloth'; // 'unsloth' | 'cloudflare'
    window.__aiImageProvider = aiImageProvider;
    let cfStatusState = {
        checked: false,
        connected: false,
        tokenValid: false,
        hasAccountId: false,
        accountIdMasked: '',
        serverConfigured: false,
        error: ''
    };
    let aiReferences = []; // [{ id, dataUrl, width, height, label }]
    window.__aiReferences = aiReferences;
    let aiHistory = []; // [{ id, dataUrl, width, height, seed, steps, guidance, model, workflow, prompt, elapsedMs, refDataUrl }]
    let aiCurrentResult = null;
    let aiStageViewMode = 'split';
    let unslothStatusState = {
        checked: false,
        reachable: false,
        authenticated: false,
        loaded: false,
        model: '',
        family: '',
        workflows: [],
        generationDefaults: null,
        supportsLivePreview: true,
        promptHint: ''
    };
    let unslothProgressPollTimer = null;
    let unslothIsGenerating = false;
    let unslothLastPreviewSeq = -1;

    function normalizeUnslothBaseUrl(raw) {
        const trimmed = String(raw || '').trim();
        if (!trimmed) return '';
        try {
            const u = new URL(trimmed);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
            return `${u.protocol}//${u.host}`;
        } catch {
            return trimmed.replace(/\/+$/, '');
        }
    }

    function isLoopbackOriginUrl(u) {
        if (!u) return false;
        try {
            const h = new URL(u).hostname.toLowerCase().replace(/^\[|\]$/g, '');
            return h === '127.0.0.1' || h === 'localhost' || h === '::1';
        } catch {
            return false;
        }
    }

    function extractUnslothError(payload, fallback) {
        if (!payload) return fallback;
        if (typeof payload === 'string') return payload.slice(0, 400);
        if (typeof payload.detail === 'string') return payload.detail;
        if (Array.isArray(payload.detail) && payload.detail.length) {
            return payload.detail.map(d => {
                const loc = Array.isArray(d.loc) ? d.loc.filter(Boolean).join('.') : '';
                return loc ? `${loc}: ${d.msg || JSON.stringify(d)}` : (d.msg || JSON.stringify(d));
            }).join('; ');
        }
        if (typeof payload.error === 'string') return payload.error;
        if (typeof payload.message === 'string') return payload.message;
        return fallback;
    }

    function getUnslothConfig() {
        const urlEl = document.getElementById('unsloth-url-input');
        const keyEl = document.getElementById('unsloth-apikey-input');
        const rawUrl = normalizeUnslothBaseUrl(urlEl?.value.trim() || localStorage.getItem('ult_unsloth_url') || '');
        const isDefaultLocal = !rawUrl || isLoopbackOriginUrl(rawUrl);
        // On Render cloud when UNSLOTH_URL is configured on the server, pass '' so server env var takes over cleanly.
        // Otherwise default to http://127.0.0.1:8888 so Direct Browser Mode (via Unsloth CORS) works automatically!
        const url = (serverIsCloud && serverUnslothEnvConfigured && isDefaultLocal)
            ? ''
            : (rawUrl || 'http://127.0.0.1:8888');
        const apiKey = (keyEl?.value.trim() || localStorage.getItem('ult_unsloth_token') || '').replace(/^bearer\s+/i, '').trim();
        const directMode = Boolean(serverIsCloud && url && isLoopbackOriginUrl(url));
        return { unslothUrl: url, apiKey, directMode };
    }

    async function directUnslothJson(baseUrl, apiPath, { method = 'GET', token = '', body = null } = {}) {
        const headers = { 'Accept': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        if (body !== null) headers['Content-Type'] = 'application/json';
        const resp = await fetch(`${baseUrl}${apiPath}`, {
            method,
            headers,
            body: body !== null ? JSON.stringify(body) : undefined
        });
        const rawText = await resp.text();
        let parsed = null;
        try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}
        return { ok: resp.ok, status: resp.status, data: parsed, rawText };
    }

    const CF_DAILY_FREE_LIMIT = 10000;
    let cfNeuronsState = {
        dateUtc: new Date().toISOString().slice(0, 10),
        used: 0,
        source: 'estimated' // 'estimated' | 'cloudflare_live'
    };

    function getUtcDateKey() {
        return new Date().toISOString().slice(0, 10);
    }

    function loadLocalCfNeuronsState() {
        const today = getUtcDateKey();
        try {
            const raw = localStorage.getItem('ult_cf_neurons_utc');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && parsed.dateUtc === today && Number.isFinite(Number(parsed.used))) {
                    cfNeuronsState = {
                        dateUtc: today,
                        used: Math.max(0, Number(parsed.used)),
                        source: parsed.source === 'cloudflare_live' ? 'cloudflare_live' : 'estimated'
                    };
                    return;
                }
            }
        } catch (e) {}
        cfNeuronsState = { dateUtc: today, used: 0, source: 'estimated' };
    }

    function saveLocalCfNeuronsState() {
        try {
            localStorage.setItem('ult_cf_neurons_utc', JSON.stringify(cfNeuronsState));
        } catch (e) {}
    }

    function syncCfQuotaFromServer(quota) {
        if (!quota || typeof quota !== 'object') return;
        const today = getUtcDateKey();
        if (cfNeuronsState.dateUtc !== today) {
            cfNeuronsState = { dateUtc: today, used: 0, source: 'estimated' };
        }
        const serverUsed = Number(quota.used);
        if (Number.isFinite(serverUsed)) {
            if (quota.exhausted) {
                cfNeuronsState.used = CF_DAILY_FREE_LIMIT;
            } else if (quota.source === 'cloudflare_live') {
                cfNeuronsState.used = Math.max(serverUsed, cfNeuronsState.used);
                cfNeuronsState.source = 'cloudflare_live';
            } else {
                cfNeuronsState.used = Math.max(serverUsed, cfNeuronsState.used);
            }
        }
        saveLocalCfNeuronsState();
        renderCloudflareNeuronsMeter();
    }

    function estimateNextCfGenerationNeurons() {
        const { model } = getCloudflareConfig();
        const { width, height } = computeAiOutputDimensions();
        const wf = document.getElementById('ai-img-workflow')?.value || 'auto';
        const refCount = (wf !== 'txt2img') ? Math.min(4, aiReferences.length) : 0;
        const stepsVal = (document.getElementById('ai-img-steps')?.value || '').trim();
        const mp = Math.max(1, (width * height) / (1024 * 1024));
        const outTiles = Math.max(1, Math.ceil((width * height) / (512 * 512)));
        const refMp = refCount * 0.25;

        if (model === '@cf/black-forest-labs/flux-2-klein-4b') {
            return Math.round(mp * 104.2 + refMp * 21.45);
        }
        if (model === '@cf/black-forest-labs/flux-2-klein-9b') {
            return Math.round(1363.64 + Math.max(0, mp - 1) * 181.82 + refMp * 181.82);
        }
        if (model === '@cf/black-forest-labs/flux-2-dev') {
            const st = Math.max(1, parseInt(stepsVal, 10) || 25);
            return Math.round(((outTiles * 37.5) + (refCount * 18.75)) * st);
        }
        if (model === '@cf/black-forest-labs/flux-1-schnell') {
            const st = Math.max(1, parseInt(stepsVal, 10) || 4);
            return Math.round(outTiles * 4.8 + st * 9.6);
        }
        return 110;
    }

    function formatUtcResetCountdown() {
        const now = new Date();
        const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
        const diffMin = Math.max(1, Math.floor((nextUtcMidnight - now.getTime()) / 60000));
        const hrs = Math.floor(diffMin / 60);
        const mins = diffMin % 60;
        return `Resets in ${hrs}h ${mins}m`;
    }

    function renderCloudflareNeuronsMeter() {
        const meter = document.getElementById('cf-neurons-meter');
        const remEl = document.getElementById('cf-neurons-remaining-text');
        const pillEl = document.getElementById('cf-neurons-source-pill');
        const fillEl = document.getElementById('cf-neurons-bar-fill');
        const imgsEl = document.getElementById('cf-neurons-imgs-left');
        const resetEl = document.getElementById('cf-neurons-reset-timer');
        if (!meter || !remEl || !fillEl) return;

        const today = getUtcDateKey();
        if (cfNeuronsState.dateUtc !== today) {
            cfNeuronsState = { dateUtc: today, used: 0, source: 'estimated' };
            saveLocalCfNeuronsState();
        }

        const remaining = Math.max(0, Math.round(CF_DAILY_FREE_LIMIT - cfNeuronsState.used));
        const pctLeft = Math.max(0, Math.min(100, (remaining / CF_DAILY_FREE_LIMIT) * 100));
        const nextCost = Math.max(1, estimateNextCfGenerationNeurons());
        const estImgsLeft = Math.floor(remaining / nextCost);

        meter.classList.remove('warn', 'danger');
        if (pctLeft <= 12) meter.classList.add('danger');
        else if (pctLeft <= 35) meter.classList.add('warn');

        remEl.textContent = `${remaining.toLocaleString()} / ${CF_DAILY_FREE_LIMIT.toLocaleString()}`;
        fillEl.style.width = `${pctLeft.toFixed(1)}%`;

        if (pillEl) {
            const isLive = cfNeuronsState.source === 'cloudflare_live';
            pillEl.textContent = isLive ? 'Live CF' : 'Tracked';
            pillEl.classList.toggle('live', isLive);
        }
        if (imgsEl) {
            imgsEl.textContent = remaining <= 0
                ? 'Daily free limit reached · Switch to Unsloth PC'
                : `~${estImgsLeft} imgs left · Next: ~${nextCost.toLocaleString()} Neurons`;
        }
        if (resetEl) {
            resetEl.textContent = formatUtcResetCountdown();
        }
    }

    window.openCloudflareUsageDashboard = function() {
        const { accountId } = getCloudflareConfig();
        const url = /^[a-f0-9]{32}$/i.test(accountId)
            ? `https://dash.cloudflare.com/${accountId}/ai/workers-ai`
            : 'https://dash.cloudflare.com/';
        window.open(url, '_blank', 'noopener');
    };

    window.resetLocalCfNeuronCounter = function() {
        cfNeuronsState = { dateUtc: getUtcDateKey(), used: 0, source: 'estimated' };
        saveLocalCfNeuronsState();
        renderCloudflareNeuronsMeter();
        logToConsole('[Cloudflare AI] Reset local browser Neuron counter for today (UTC).', 'info');
        window.checkCloudflareAiStatus(false);
    };

    setInterval(() => {
        if (aiImageProvider === 'cloudflare') {
            renderCloudflareNeuronsMeter();
        }
    }, 60000);

    function getCloudflareConfig() {
        const accEl = document.getElementById('cf-account-id-input');
        const tokEl = document.getElementById('cf-api-token-input');
        const modelEl = document.getElementById('cf-ai-model');
        const accountId = (accEl?.value.trim() || localStorage.getItem('ult_cf_account_id') || '').trim();
        const apiToken = (tokEl?.value.trim() || localStorage.getItem('ult_cf_api_token') || '').replace(/^bearer\s+/i, '').trim();
        const model = modelEl?.value || localStorage.getItem('ult_cf_model') || '@cf/black-forest-labs/flux-2-klein-4b';
        return { accountId, apiToken, model };
    }

    function restoreUnslothSavedConfig() {
        try {
            const savedUrl = localStorage.getItem('ult_unsloth_url');
            const savedKey = localStorage.getItem('ult_unsloth_token');
            const urlEl = document.getElementById('unsloth-url-input');
            const keyEl = document.getElementById('unsloth-apikey-input');
            if (savedUrl && urlEl) urlEl.value = savedUrl;
            if (savedKey && keyEl) keyEl.value = savedKey;

            const savedCfAcc = localStorage.getItem('ult_cf_account_id');
            const savedCfTok = localStorage.getItem('ult_cf_api_token');
            const savedCfModel = localStorage.getItem('ult_cf_model');
            const accEl = document.getElementById('cf-account-id-input');
            const tokEl = document.getElementById('cf-api-token-input');
            const modEl = document.getElementById('cf-ai-model');
            if (savedCfAcc && accEl) accEl.value = savedCfAcc;
            if (savedCfTok && tokEl) tokEl.value = savedCfTok;
            if (savedCfModel && modEl) modEl.value = savedCfModel;

            const savedProv = localStorage.getItem('ult_ai_provider');
            if (savedProv === 'cloudflare' || savedProv === 'unsloth') {
                aiImageProvider = savedProv;
                window.__aiImageProvider = savedProv;
            }
        } catch (e) {}
    }

    window.toggleCloudflareSettings = function(forceOpen = null) {
        const drawer = document.getElementById('cf-settings-drawer');
        if (!drawer) return;
        if (forceOpen === true) drawer.classList.remove('hidden');
        else if (forceOpen === false) drawer.classList.add('hidden');
        else drawer.classList.toggle('hidden');
    };

    function renderCloudflareStatusUI() {
        const card = document.getElementById('cf-ai-conn-card');
        const dot = document.getElementById('cf-status-dot');
        const titleEl = document.getElementById('cf-status-title');
        const subEl = document.getElementById('cf-status-sub');
        const stagePill = document.getElementById('ai-stage-model-pill');
        const navDot = document.getElementById('nav-unsloth-dot');
        if (!card || !dot || !titleEl || !subEl) return;

        card.classList.remove('connected', 'auth-needed', 'offline');
        dot.classList.remove('checking', 'online', 'warn', 'offline');
        const { model } = getCloudflareConfig();
        const shortModel = model.split('/').pop();

        if (cfStatusState.connected) {
            card.classList.add('connected');
            dot.classList.add('online');
            titleEl.textContent = `Cloudflare AI Ready · ${shortModel}`;
            subEl.textContent = cfStatusState.serverConfigured && !document.getElementById('cf-api-token-input')?.value.trim()
                ? '24/7 Cloud (Render Env) · 10k free Neurons/day'
                : `24/7 Cloud · Account ${cfStatusState.accountIdMasked || 'connected'}`;
            if (aiImageProvider === 'cloudflare') {
                if (stagePill) stagePill.textContent = `CF · ${shortModel}`;
                if (navDot) { navDot.classList.remove('hidden', 'warn'); }
            }
        } else if (cfStatusState.tokenValid && !cfStatusState.hasAccountId) {
            card.classList.add('auth-needed');
            dot.classList.add('warn');
            titleEl.textContent = 'Token Valid · Paste Account ID';
            subEl.textContent = 'Copy 32-char ID from dash.cloudflare.com URL';
            if (aiImageProvider === 'cloudflare' && stagePill) stagePill.textContent = 'CF · Need Account ID';
        } else {
            card.classList.add('auth-needed');
            dot.classList.add('warn');
            titleEl.textContent = 'Cloudflare Workers AI (PC Off · 24/7)';
            subEl.textContent = '10,000 free Neurons/day · Paste Account ID + Token';
            if (aiImageProvider === 'cloudflare' && stagePill) stagePill.textContent = 'Cloudflare Setup';
        }
        renderCloudflareNeuronsMeter();
    }

    window.checkCloudflareAiStatus = async function(explicit = false) {
        const { accountId, apiToken } = getCloudflareConfig();
        const refreshBtn = document.getElementById('btn-cf-refresh');
        if (refreshBtn && explicit) refreshBtn.querySelector('i')?.classList.add('fa-spin');
        try {
            const res = await fetch('/api/cloudflare-ai/status', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(apiToken ? { 'x-cf-token': apiToken } : {})
                },
                body: JSON.stringify({ accountId })
            });
            const data = await res.json();
            cfStatusState = {
                checked: true,
                connected: Boolean(data?.connected),
                tokenValid: Boolean(data?.tokenValid),
                hasAccountId: Boolean(data?.hasAccountId),
                accountIdMasked: data?.accountIdMasked || '',
                serverConfigured: Boolean(data?.serverConfigured),
                error: data?.error || ''
            };
            if (data?.detectedAccountId) {
                const accEl = document.getElementById('cf-account-id-input');
                if (accEl && !accEl.value.trim()) accEl.value = data.detectedAccountId;
                try { localStorage.setItem('ult_cf_account_id', data.detectedAccountId); } catch (e) {}
            }
            if (data?.quota) {
                syncCfQuotaFromServer(data.quota);
            }
            renderCloudflareStatusUI();
            if (aiImageProvider === 'cloudflare' && activeTabId === 'tab-ai-image') {
                if (cfStatusState.connected) {
                    if (explicit) window.toggleCloudflareSettings(false);
                    showAiStageNotice('', 'info');
                } else {
                    window.toggleCloudflareSettings(true);
                    if (explicit && cfStatusState.error) {
                        showAiStageNotice(escapeHtml(cfStatusState.error), cfStatusState.tokenValid ? 'info' : 'warn');
                    }
                }
            }
        } catch (err) {
            if (explicit) showAiStageNotice(`Cloudflare check error: ${escapeHtml(err.message)}`, 'error');
        } finally {
            if (refreshBtn) refreshBtn.querySelector('i')?.classList.remove('fa-spin');
        }
    };

    window.saveCloudflareCredsAndConnect = async function() {
        const accVal = (document.getElementById('cf-account-id-input')?.value.trim() || '');
        const tokVal = (document.getElementById('cf-api-token-input')?.value.trim() || '').replace(/^bearer\s+/i, '').trim();
        const modVal = document.getElementById('cf-ai-model')?.value || '@cf/black-forest-labs/flux-2-klein-9b';
        try {
            if (accVal) localStorage.setItem('ult_cf_account_id', accVal);
            else localStorage.removeItem('ult_cf_account_id');
            if (tokVal) localStorage.setItem('ult_cf_api_token', tokVal);
            else localStorage.removeItem('ult_cf_api_token');
            localStorage.setItem('ult_cf_model', modVal);
        } catch (e) {}
        await window.checkCloudflareAiStatus(true);
    };

    window.switchAiImageProvider = function(provider) {
        const next = provider === 'cloudflare' ? 'cloudflare' : 'unsloth';
        aiImageProvider = next;
        window.__aiImageProvider = next;
        try { localStorage.setItem('ult_ai_provider', next); } catch (e) {}

        document.querySelectorAll('.ai-provider-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.provider === next);
        });
        document.getElementById('unsloth-conn-card')?.classList.toggle('hidden', next !== 'unsloth');
        document.getElementById('cf-ai-conn-card')?.classList.toggle('hidden', next !== 'cloudflare');

        if (activeTabId === 'tab-ai-image' && optionBadge) {
            optionBadge.textContent = next === 'cloudflare' ? 'Cloudflare 24/7' : 'Unsloth Local';
        }
        showAiStageNotice('', 'info');

        if (next === 'cloudflare') {
            renderCloudflareStatusUI();
            if (!cfStatusState.checked) window.checkCloudflareAiStatus(false);
            else if (cfStatusState.connected) window.toggleCloudflareSettings(false);
            else window.toggleCloudflareSettings(true);
        } else {
            renderUnslothStatusUI();
            if (!unslothStatusState.checked) window.checkUnslothStatus(false);
        }
        window.updateAiWorkflowControls();
    };

    function showAiStageNotice(message, type = 'warn') {
        const el = document.getElementById('ai-stage-notice');
        if (!el) return;
        if (!message) {
            el.classList.add('hidden');
            el.textContent = '';
            return;
        }
        el.className = `ai-stage-notice ${type}`;
        el.innerHTML = message;
    }

    window.toggleUnslothSettings = function(forceOpen = null) {
        const drawer = document.getElementById('unsloth-settings-drawer');
        if (!drawer) return;
        if (forceOpen === true) drawer.classList.remove('hidden');
        else if (forceOpen === false) drawer.classList.add('hidden');
        else drawer.classList.toggle('hidden');
    };

    window.switchUnslothAuthMode = function(mode) {
        document.querySelectorAll('.unsloth-auth-tab').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.authMode === mode);
        });
        document.getElementById('unsloth-auth-apikey')?.classList.toggle('hidden', mode !== 'apikey');
        document.getElementById('unsloth-auth-login')?.classList.toggle('hidden', mode !== 'login');
    };

    window.openUnslothStudioWeb = function() {
        const { unslothUrl } = getUnslothConfig();
        if (/^https?:\/\//i.test(unslothUrl)) {
            window.open(unslothUrl, '_blank', 'noopener');
        }
    };

    window.saveUnslothApiKeyAndConnect = async function() {
        const rawUrl = normalizeUnslothBaseUrl(document.getElementById('unsloth-url-input')?.value.trim() || '');
        const urlEl = document.getElementById('unsloth-url-input');
        if (urlEl && rawUrl) urlEl.value = rawUrl;
        const urlVal = rawUrl || (serverIsCloud && serverUnslothEnvConfigured ? '' : 'http://127.0.0.1:8888');
        const keyVal = (document.getElementById('unsloth-apikey-input')?.value.trim() || '').replace(/^bearer\s+/i, '').trim();
        try {
            if (urlVal) localStorage.setItem('ult_unsloth_url', urlVal);
            else localStorage.removeItem('ult_unsloth_url');
            if (keyVal) localStorage.setItem('ult_unsloth_token', keyVal);
            else localStorage.removeItem('ult_unsloth_token');
        } catch (e) {}
        await window.checkUnslothStatus(true);
    };

    window.loginToUnslothStudio = async function() {
        const { unslothUrl, directMode } = getUnslothConfig();
        const username = document.getElementById('unsloth-login-user')?.value.trim() || 'unsloth';
        const password = document.getElementById('unsloth-login-pass')?.value || '';
        const btn = document.getElementById('btn-unsloth-login');
        if (!password) {
            showAiStageNotice('Enter your Unsloth Studio password to sign in.', 'error');
            return;
        }
        const origHtml = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Signing in...';
        }
        try {
            let accessToken = '';
            if (directMode) {
                const lr = await directUnslothJson(unslothUrl, '/api/auth/login', {
                    method: 'POST',
                    body: { username, password }
                });
                if (!lr.ok || !lr.data?.access_token) {
                    throw new Error(extractUnslothError(lr.data, `Unsloth login failed (HTTP ${lr.status})`));
                }
                accessToken = lr.data.access_token;
            } else {
                const res = await fetch('/api/unsloth/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ unslothUrl, username, password })
                });
                const data = await res.json();
                if (!data || !data.success || !data.accessToken) {
                    throw new Error(data?.error || 'Login failed');
                }
                accessToken = data.accessToken;
            }
            const keyInput = document.getElementById('unsloth-apikey-input');
            if (keyInput) keyInput.value = accessToken;
            const passInput = document.getElementById('unsloth-login-pass');
            if (passInput) passInput.value = '';
            try {
                if (unslothUrl) localStorage.setItem('ult_unsloth_url', unslothUrl);
                localStorage.setItem('ult_unsloth_token', accessToken);
            } catch (e) {}
            logToConsole('[Unsloth Studio] Signed in successfully and stored session token.', 'success');
            showAiStageNotice('', 'info');
            await window.checkUnslothStatus(true);
        } catch (err) {
            logToConsole(`[Unsloth Login Error] ${err.message}`, 'error');
            showAiStageNotice(`<strong>Unsloth sign-in failed:</strong> ${escapeHtml(err.message)}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = origHtml;
            }
        }
    };

    function renderUnslothStatusUI() {
        const card = document.getElementById('unsloth-conn-card');
        const dot = document.getElementById('unsloth-status-dot');
        const titleEl = document.getElementById('unsloth-status-title');
        const subEl = document.getElementById('unsloth-status-sub');
        const wfWrap = document.getElementById('unsloth-workflow-badges');
        const navDot = document.getElementById('nav-unsloth-dot');
        const stagePill = document.getElementById('ai-stage-model-pill');
        const hintBox = document.getElementById('ai-model-hint-box');
        if (!card || !dot || !titleEl || !subEl) return;

        card.classList.remove('connected', 'auth-needed', 'offline');
        dot.classList.remove('checking', 'online', 'warn', 'offline');
        if (navDot) navDot.classList.remove('hidden', 'warn');

        const st = unslothStatusState;
        const cloudGuide = document.getElementById('unsloth-cloud-guide');
        if (cloudGuide) {
            cloudGuide.classList.toggle('hidden', !(st.isCloud || serverIsCloud) || st.authenticated);
        }

        if (!st.reachable) {
            card.classList.add(st.needsTunnel ? 'auth-needed' : 'offline');
            dot.classList.add(st.needsTunnel ? 'warn' : 'offline');
            if (navDot) {
                if (st.needsTunnel) navDot.classList.add('warn');
                else navDot.classList.add('hidden');
            }
            if (st.needsTunnel) {
                titleEl.textContent = 'Connect Unsloth (CORS or Tunnel)';
                subEl.textContent = 'Add site to Unsloth CORS or paste Cloudflare URL';
                if (stagePill) stagePill.textContent = 'Setup Needed';
            } else {
                titleEl.textContent = 'Unsloth Studio Offline';
                subEl.textContent = `Start Unsloth Studio at ${st.baseUrl || '127.0.0.1:8888'}`;
                if (stagePill) stagePill.textContent = 'Unsloth Offline';
            }
            if (wfWrap) { wfWrap.classList.add('hidden'); wfWrap.innerHTML = ''; }
            if (hintBox) hintBox.classList.add('hidden');
            return;
        }

        if (!st.authenticated) {
            card.classList.add('auth-needed');
            dot.classList.add('warn');
            if (navDot) navDot.classList.add('warn');
            titleEl.textContent = 'Unsloth Running · Connect Key / Login';
            subEl.textContent = `${st.baseUrl || 'http://127.0.0.1:8888'} (Auth required)`;
            if (wfWrap) { wfWrap.classList.add('hidden'); wfWrap.innerHTML = ''; }
            if (stagePill) stagePill.textContent = 'Unsloth Auth Needed';
            if (hintBox) hintBox.classList.add('hidden');
            if (st.defaultUsername) {
                const userEl = document.getElementById('unsloth-login-user');
                if (userEl && !userEl.value) userEl.value = st.defaultUsername;
            }
            return;
        }

        card.classList.add('connected');
        dot.classList.add(st.loaded ? 'online' : 'warn');
        if (navDot && !st.loaded) navDot.classList.add('warn');

        if (st.loaded) {
            const shortModel = (st.model || 'Image Model Loaded').split('/').pop();
            const quant = st.ggufVariant ? ` (${st.ggufVariant})` : '';
            const modeTag = st.directMode ? 'Direct Browser' : 'Connected';
            titleEl.textContent = `${shortModel}${quant}`;
            subEl.textContent = `${modeTag} · ${st.family || st.engine || 'Diffusion'} on ${st.device || 'GPU'}`;
            if (stagePill) stagePill.textContent = `${shortModel}${quant}`;

            if (wfWrap) {
                const wfs = Array.isArray(st.workflows) ? st.workflows : [];
                const badges = [];
                if (wfs.includes('reference')) badges.push('<span class="unsloth-wf-pill supported">✓ Reference</span>');
                if (wfs.includes('edit')) badges.push('<span class="unsloth-wf-pill supported">✓ Edit</span>');
                if (wfs.includes('img2img')) badges.push('<span class="unsloth-wf-pill supported">✓ Img2Img</span>');
                if (st.supportsLivePreview) badges.push('<span class="unsloth-wf-pill">⚡ Live Preview</span>');
                if (st.generationDefaults?.steps) badges.push(`<span class="unsloth-wf-pill">${st.generationDefaults.steps} steps default</span>`);
                wfWrap.innerHTML = badges.join('');
                wfWrap.classList.toggle('hidden', badges.length === 0);
            }

            const stepsInput = document.getElementById('ai-img-steps');
            const guidanceInput = document.getElementById('ai-img-guidance');
            if (stepsInput && st.generationDefaults?.steps) {
                stepsInput.placeholder = `Auto (${st.generationDefaults.steps})`;
            }
            if (guidanceInput && st.generationDefaults?.guidance !== undefined) {
                guidanceInput.placeholder = `Auto (${st.generationDefaults.guidance})`;
            }
            if (hintBox) {
                if (st.promptHint) {
                    hintBox.innerHTML = `<i class="fa-solid fa-lightbulb" style="color:#22d3ee;"></i> <strong>Model Tip:</strong> ${escapeHtml(st.promptHint)}`;
                    hintBox.classList.remove('hidden');
                } else {
                    hintBox.classList.add('hidden');
                }
            }
        } else {
            titleEl.textContent = 'Connected · No Image Model Loaded';
            subEl.textContent = 'Open Unsloth → Images and load flux-3-image-klein';
            if (stagePill) stagePill.textContent = 'No Model Loaded';
            if (wfWrap) {
                wfWrap.innerHTML = `<button type="button" class="ai-mini-btn primary" onclick="openUnslothStudioWeb()"><i class="fa-solid fa-arrow-up-right-from-square"></i> Load Model in Unsloth Studio</button>`;
                wfWrap.classList.remove('hidden');
            }
            if (hintBox) hintBox.classList.add('hidden');
        }
        window.updateAiWorkflowControls();
    }

    window.checkUnslothStatus = async function(explicit = false) {
        const { unslothUrl, apiKey, directMode } = getUnslothConfig();
        const refreshBtn = document.getElementById('btn-unsloth-refresh');
        if (refreshBtn && explicit) {
            refreshBtn.querySelector('i')?.classList.add('fa-spin');
        }
        try {
            let data = null;

            if (directMode) {
                // Direct Browser -> Local Unsloth (works from https://ultdownloader.onrender.com when CORS origin is allowed in Unsloth!)
                try {
                    const health = await directUnslothJson(unslothUrl, '/api/health');
                    if (!health.ok) {
                        data = {
                            success: true,
                            reachable: false,
                            isCloud: true,
                            needsTunnel: true,
                            baseUrl: unslothUrl,
                            error: `Direct browser check to ${unslothUrl} returned HTTP ${health.status}.`
                        };
                    } else {
                        let authInfo = null;
                        try {
                            const ar = await directUnslothJson(unslothUrl, '/api/auth/status');
                            if (ar.ok) authInfo = ar.data;
                        } catch {}
                        const imgRes = await directUnslothJson(unslothUrl, '/api/inference/images/status', { token: apiKey });
                        if (imgRes.status === 401 || imgRes.status === 403) {
                            data = {
                                success: true,
                                reachable: true,
                                isCloud: true,
                                directMode: true,
                                baseUrl: unslothUrl,
                                authenticated: false,
                                defaultUsername: authInfo?.default_username || 'unsloth',
                                loaded: false,
                                error: apiKey
                                    ? 'Unsloth Studio rejected the API key (401). Paste a valid sk-unsloth-... key or sign in below.'
                                    : 'Unsloth Studio reached directly on your PC! Paste your sk-unsloth-... API key or sign in below.'
                            };
                        } else if (!imgRes.ok) {
                            data = {
                                success: true,
                                reachable: true,
                                isCloud: true,
                                directMode: true,
                                baseUrl: unslothUrl,
                                authenticated: false,
                                loaded: false,
                                error: extractUnslothError(imgRes.data, `Unsloth returned HTTP ${imgRes.status}`)
                            };
                        } else {
                            const st = imgRes.data || {};
                            data = {
                                success: true,
                                reachable: true,
                                isCloud: true,
                                directMode: true,
                                baseUrl: unslothUrl,
                                authenticated: true,
                                defaultUsername: authInfo?.default_username || 'unsloth',
                                loaded: Boolean(st.loaded),
                                model: st.display_repo_id || st.repo_id || '',
                                family: st.family || '',
                                ggufVariant: st.gguf_variant || '',
                                engine: st.engine || '',
                                device: st.device || '',
                                workflows: Array.isArray(st.workflows) ? st.workflows : [],
                                generationDefaults: st.generation_defaults || null,
                                supportsNegativePrompt: st.supports_negative_prompt !== false,
                                supportsGuidance: st.supports_guidance !== false,
                                supportsLivePreview: Boolean(st.supports_live_preview),
                                promptHint: st.prompt_hint || '',
                                error: ''
                            };
                        }
                    }
                } catch (directErr) {
                    data = {
                        success: true,
                        reachable: false,
                        isCloud: true,
                        needsTunnel: true,
                        baseUrl: unslothUrl,
                        authenticated: false,
                        loaded: false,
                        error: `Browser could not reach ${unslothUrl} directly. Make sure Unsloth Studio is running and ${window.location.origin} is added under Settings → Remote & LAN → Browser access (CORS) (allow Local Network Access if Chrome prompts), OR click Cloudflare URL → Start and paste the https://...trycloudflare.com URL.`
                    };
                }
            } else {
                const res = await fetch('/api/unsloth/status', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(apiKey ? { 'x-unsloth-token': apiKey } : {})
                    },
                    body: JSON.stringify({ unslothUrl })
                });
                data = await res.json();
            }

            unslothStatusState = {
                checked: true,
                reachable: Boolean(data?.reachable),
                isCloud: Boolean(data?.isCloud || serverIsCloud),
                directMode: Boolean(data?.directMode),
                needsTunnel: Boolean(data?.needsTunnel),
                authenticated: Boolean(data?.authenticated),
                loaded: Boolean(data?.loaded),
                baseUrl: data?.baseUrl || unslothUrl,
                defaultUsername: data?.defaultUsername || 'unsloth',
                model: data?.model || '',
                family: data?.family || '',
                ggufVariant: data?.ggufVariant || '',
                engine: data?.engine || '',
                device: data?.device || '',
                workflows: Array.isArray(data?.workflows) ? data.workflows : [],
                generationDefaults: data?.generationDefaults || null,
                supportsNegativePrompt: data?.supportsNegativePrompt !== false,
                supportsGuidance: data?.supportsGuidance !== false,
                supportsLivePreview: Boolean(data?.supportsLivePreview),
                promptHint: data?.promptHint || '',
                error: data?.error || ''
            };
            renderUnslothStatusUI();

            if (activeTabId === 'tab-ai-image') {
                if (unslothStatusState.needsTunnel) {
                    window.toggleUnslothSettings(true);
                    if (explicit && unslothStatusState.error) {
                        showAiStageNotice(escapeHtml(unslothStatusState.error), 'info');
                    }
                } else if (unslothStatusState.reachable && !unslothStatusState.authenticated) {
                    window.toggleUnslothSettings(true);
                    if (explicit && unslothStatusState.error) {
                        showAiStageNotice(escapeHtml(unslothStatusState.error), 'warn');
                    }
                } else if (unslothStatusState.authenticated) {
                    if (explicit) window.toggleUnslothSettings(false);
                    if (!unslothStatusState.loaded) {
                        showAiStageNotice('Unsloth Studio is connected! Open <strong>Unsloth Studio → Images</strong> and load your image model (e.g. <code>flux-3-image-klein</code>), then click Refresh.', 'info');
                    } else {
                        showAiStageNotice('', 'info');
                    }
                } else if (explicit && unslothStatusState.error) {
                    showAiStageNotice(escapeHtml(unslothStatusState.error), 'error');
                }
            }
        } catch (err) {
            unslothStatusState.checked = true;
            unslothStatusState.reachable = false;
            unslothStatusState.authenticated = false;
            renderUnslothStatusUI();
            if (explicit) {
                logToConsole(`[Unsloth Status Error] ${err.message}`, 'error');
            }
        } finally {
            if (refreshBtn) refreshBtn.querySelector('i')?.classList.remove('fa-spin');
        }
    };

    window.onAiImageTabActivated = function() {
        window.switchAiImageProvider(aiImageProvider);
        window.updateAiWorkflowControls();
        updateActionBtnForTab();
    };

    const AI_STYLE_PRESETS = {
        yt_thumb: {
            label: 'YT Thumbnail',
            suffix: 'high-impact viral YouTube thumbnail style, dramatic cinematic rim lighting, ultra-sharp details, vibrant rich contrast, eye-catching composition'
        },
        realistic: {
            label: 'Realistic Photo',
            suffix: 'ultra-sharp realistic DSLR candid photograph, natural lens depth of field, authentic lighting, crisp textures, true-to-life colors'
        },
        cyberpunk: {
            label: 'Cyberpunk',
            suffix: 'neon cyberpunk night aesthetic, glowing purple and cyan city lights, wet reflective surfaces, moody atmospheric cinematic lighting'
        },
        anime: {
            label: 'Anime Art',
            suffix: 'vibrant modern anime key-art illustration style, crisp detailed lineart, dramatic cel-shaded lighting, rich expressive colors'
        },
        render3d: {
            label: '3D Render',
            suffix: 'stylized 3D Pixar-quality cinematic character and environment render, soft studio key lighting, smooth subsurface materials, ultra-clean detail'
        },
        studio_bg: {
            label: 'Studio BG',
            suffix: 'clean dark creator streaming studio background with subtle purple and cyan RGB rim lighting, sharp foreground subject separation'
        }
    };
    let activeAiStyleId = '';

    window.toggleAiStyleChip = function(styleId) {
        activeAiStyleId = (activeAiStyleId === styleId) ? '' : (AI_STYLE_PRESETS[styleId] ? styleId : '');
        document.querySelectorAll('#ai-style-chips .ai-prompt-chip').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.styleId === activeAiStyleId);
        });
        const tagEl = document.getElementById('ai-style-active-tag');
        if (tagEl) {
            if (activeAiStyleId && AI_STYLE_PRESETS[activeAiStyleId]) {
                tagEl.textContent = `Active: ${AI_STYLE_PRESETS[activeAiStyleId].label}`;
                tagEl.classList.remove('hidden');
            } else {
                tagEl.classList.add('hidden');
            }
        }
        updateGeneratedCommand();
    };

    function composeAiPromptWithStyle(rawPrompt) {
        const base = String(rawPrompt || '').trim();
        const style = activeAiStyleId ? AI_STYLE_PRESETS[activeAiStyleId] : null;
        if (!style) return base;
        if (!base) return style.suffix;
        if (base.toLowerCase().includes(style.suffix.slice(0, 28).toLowerCase())) return base;
        return `${base}. Style: ${style.suffix}`;
    }

    window.applyAiPromptPreset = function(text) {
        const area = document.getElementById('ai-img-prompt');
        if (!area) return;
        area.value = text;
        area.focus();
        updateGeneratedCommand();
    };

    async function requestAiWrittenPrompt({ mode = 'enhance' } = {}) {
        const promptEl = document.getElementById('ai-img-prompt');
        const rawNote = (promptEl?.value || '').trim();
        const styleObj = activeAiStyleId ? AI_STYLE_PRESETS[activeAiStyleId] : null;
        const userNote = styleObj
            ? (rawNote ? `${rawNote}. Apply style: ${styleObj.suffix}` : `Apply style: ${styleObj.suffix}`)
            : rawNote;
        const workflow = document.getElementById('ai-img-workflow')?.value || 'auto';
        const hasRef = aiReferences.length > 0;

        if (!hasRef && !userNote) {
            throw new Error('Paste a reference image (Ctrl+V), pick a Style Boost, or type a couple words first!');
        }

        const { accountId, apiToken } = getCloudflareConfig();
        const hasCloudflareCreds = Boolean(serverCloudflareEnvConfigured || (apiToken && /^[a-f0-9]{32}$/i.test(accountId)));
        const errors = [];

        // 1. Try Cloudflare Llama 4 Scout Vision (fast ~1.5s, ~10 Neurons, works even while Unsloth is your image GPU!)
        if (hasCloudflareCreds) {
            try {
                const visionImage = hasRef ? await resizeDataUrlForCloudflare(aiReferences[0].dataUrl, 768) : '';
                const res = await fetch('/api/cloudflare-ai/describe', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(apiToken ? { 'x-cf-token': apiToken } : {})
                    },
                    body: JSON.stringify({
                        accountId,
                        mode,
                        prompt: userNote,
                        workflow,
                        image: visionImage
                    })
                });
                const data = await res.json();
                if (data?.quota) syncCfQuotaFromServer(data.quota);
                if (res.ok && data?.success && data.enhancedPrompt) {
                    return { prompt: data.enhancedPrompt, source: 'Cloudflare Vision AI' };
                }
                errors.push(data?.error || `Cloudflare Vision HTTP ${res.status}`);
            } catch (e) {
                errors.push(e.message);
            }
        }

        // 2. Fallback: Unsloth Studio built-in FLUX.3 Prompt Upsampler
        const { unslothUrl, apiKey, directMode } = getUnslothConfig();
        if (unslothStatusState.authenticated || unslothUrl) {
            try {
                const basePrompt = mode === 'remake'
                    ? (userNote
                        ? `Create a brand-new original wide-angle photo inspired by this scene (different people, fresh angle, no brand logos or overlay text). User tweak: ${userNote}`
                        : 'Create a brand-new original wide-angle photo inspired by this scene with different people, a fresh camera angle, and zero overlay title text or brand logos.')
                    : (userNote || 'Enhance into a vivid, ultra-sharp cinematic photograph.');
                const refPayload = hasRef ? [await resizeDataUrlForCloudflare(aiReferences[0].dataUrl, 768)] : [];

                if (directMode) {
                    const up = await directUnslothJson(unslothUrl, '/api/inference/images/prompt-upsampler/preview', {
                        method: 'POST',
                        token: apiKey,
                        body: { prompt: basePrompt, ...(refPayload.length ? { reference_images: refPayload } : {}) }
                    });
                    if (up.ok && up.data?.enhanced_prompt) {
                        return { prompt: String(up.data.enhanced_prompt).trim(), source: 'Unsloth Prompt Upsampler' };
                    }
                    errors.push(extractUnslothError(up.data, `Unsloth upsampler HTTP ${up.status}`));
                } else {
                    const upRes = await fetch('/api/unsloth/enhance-prompt', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            ...(apiKey ? { 'x-unsloth-token': apiKey } : {})
                        },
                        body: JSON.stringify({ unslothUrl, prompt: basePrompt, referenceImages: refPayload })
                    });
                    const upData = await upRes.json();
                    if (upRes.ok && upData?.success && upData.enhancedPrompt) {
                        return { prompt: upData.enhancedPrompt, source: 'Unsloth Prompt Upsampler' };
                    }
                    errors.push(upData?.error || `Unsloth upsampler HTTP ${upRes.status}`);
                }
            } catch (e) {
                errors.push(e.message);
            }
        }

        throw new Error(
            errors.length
                ? `Could not auto-write prompt (${errors[0]}). Connect Cloudflare AI (Account ID + Token) for instant AI Vision prompt writing!`
                : 'Connect Cloudflare AI (Account ID + Token) once so AI Vision can read your reference image and write prompts automatically!'
        );
    }

    window.aiWritePromptFromReference = async function() {
        const btn = document.getElementById('btn-ai-write-prompt');
        const promptEl = document.getElementById('ai-img-prompt');
        if (!btn || btn.disabled) return;
        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Writing...</span>';
        showAiStageNotice('', 'info');
        try {
            const wf = document.getElementById('ai-img-workflow')?.value || 'auto';
            const mode = (wf === 'txt2img' || (aiReferences.length > 0 && !promptEl?.value.trim())) ? 'remake' : 'enhance';
            const res = await requestAiWrittenPrompt({ mode });
            if (promptEl) {
                promptEl.value = res.prompt;
                promptEl.focus();
            }
            updateGeneratedCommand();
            showAiStageNotice(`<i class="fa-solid fa-sparkles"></i> Wrote prompt via <strong>${escapeHtml(res.source)}</strong> — review or click Generate!`, 'info');
            logToConsole(`[AI Prompt Writer] Generated prompt via ${res.source}.`, 'success');
        } catch (err) {
            showAiStageNotice(`<strong>AI Write Prompt:</strong> ${escapeHtml(err.message)}`, 'warn');
            logToConsole(`[AI Prompt Writer Error] ${err.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHtml;
        }
    };

    window.magicRemakeNewImage = async function() {
        if (isTaskRunning) return;
        const btn = document.getElementById('btn-ai-magic-remake');
        const promptEl = document.getElementById('ai-img-prompt');
        if (!btn || btn.disabled) return;

        if (aiReferences.length === 0 && !(promptEl?.value || '').trim()) {
            showAiStageNotice('Paste a reference image (<kbd>Ctrl+V</kbd>) or type 2–3 words first, then click <strong>Magic Remake</strong>!', 'warn');
            promptEl?.focus();
            return;
        }

        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<span class="magic-remake-main"><i class="fa-solid fa-spinner fa-spin"></i> <span>Reading reference &amp; writing brand-new prompt...</span></span><span class="magic-remake-sub">AI Vision is describing a fresh original scene (no copied faces/text/logos)</span>';
        showAiStageNotice('', 'info');

        try {
            const res = await requestAiWrittenPrompt({ mode: 'remake' });
            if (promptEl) promptEl.value = res.prompt;

            // Switch to Text Only so FLUX generates a 100% BRAND-NEW original photo from the fresh description instead of copying old faces/logos!
            const wfSel = document.getElementById('ai-img-workflow');
            if (wfSel) {
                wfSel.value = 'txt2img';
                window.updateAiWorkflowControls();
            }

            logToConsole(`[Magic Remake] AI Vision (${res.source}) wrote brand-new prompt — starting generation!`, 'success');
            btn.disabled = false;
            btn.innerHTML = origHtml;
            actionBtn?.click();
        } catch (err) {
            showAiStageNotice(`<strong>Magic Remake:</strong> ${escapeHtml(err.message)}`, 'warn');
            logToConsole(`[Magic Remake Error] ${err.message}`, 'error');
            btn.disabled = false;
            btn.innerHTML = origHtml;
        }
    };

    window.updateAiStrengthLabel = function() {
        const slider = document.getElementById('ai-img-strength');
        const label = document.getElementById('ai-img-strength-val');
        if (!slider || !label) return;
        const v = parseFloat(slider.value) || 0.65;
        let tag = 'Balanced';
        if (v <= 0.35) tag = 'Keep Close';
        else if (v <= 0.55) tag = 'Subtle Change';
        else if (v >= 0.80) tag = 'Heavy Redraw';
        label.textContent = `${v.toFixed(2)} · ${tag}`;
    };

    window.updateAiWorkflowControls = function() {
        const wf = document.getElementById('ai-img-workflow')?.value || 'auto';
        const strengthGroup = document.getElementById('ai-strength-group');
        if (strengthGroup) {
            const wfs = unslothStatusState.workflows || [];
            const usesNativeRefOrEdit = aiImageProvider === 'cloudflare'
                || (wf === 'reference' || wf === 'edit')
                || (wf === 'auto' && (wfs.includes('reference') || wfs.includes('edit')));
            strengthGroup.classList.toggle('dimmed', wf === 'txt2img' || usesNativeRefOrEdit);
        }
        if (aiImageProvider === 'cloudflare') {
            renderCloudflareStatusUI();
            const modVal = document.getElementById('cf-ai-model')?.value;
            if (modVal) { try { localStorage.setItem('ult_cf_model', modVal); } catch (e) {} }
            renderCloudflareNeuronsMeter();
        }
        updateActionBtnForTab();
        updateGeneratedCommand();
    };

    window.randomizeAiSeed = function() {
        const seedEl = document.getElementById('ai-img-seed');
        if (seedEl) seedEl.value = '-1';
    };

    function normalizeImageToRefEntry(srcDataUrl, label = '') {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
                const MAX_SIDE = serverIsCloud ? 1536 : 2048;
                let w = img.naturalWidth || img.width;
                let h = img.naturalHeight || img.height;
                if (!w || !h) return reject(new Error('Invalid image dimensions'));

                let targetW = w;
                let targetH = h;
                if (Math.max(w, h) > MAX_SIDE) {
                    const scale = MAX_SIDE / Math.max(w, h);
                    targetW = Math.max(16, Math.round(w * scale));
                    targetH = Math.max(16, Math.round(h * scale));
                }

                const canvas = document.createElement('canvas');
                canvas.width = targetW;
                canvas.height = targetH;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, targetW, targetH);

                // Keep uploads crisp & tunnel/Render-friendly (use high-quality JPEG when PNG > 1.5MB)
                let outUrl = canvas.toDataURL('image/png');
                if (outUrl.length > 2 * 1024 * 1024) {
                    outUrl = canvas.toDataURL('image/jpeg', 0.92);
                }
                resolve({
                    id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    dataUrl: outUrl,
                    width: targetW,
                    height: targetH,
                    label: label || 'Reference'
                });
            };
            img.onerror = () => reject(new Error('Could not decode pasted image'));
            img.src = srcDataUrl;
        });
    }

    function readBlobAsDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(new Error('Failed to read image blob'));
            reader.readAsDataURL(blob);
        });
    }

    async function addAiReferenceFromBlob(blob, { replacePrimary = false, label = '' } = {}) {
        if (!blob) return;
        const rawDataUrl = typeof blob === 'string' ? blob : await readBlobAsDataUrl(blob);
        const entry = await normalizeImageToRefEntry(rawDataUrl, label);
        if (replacePrimary || aiReferences.length === 0) {
            if (replacePrimary) aiReferences = [entry];
            else aiReferences.push(entry);
        } else if (aiReferences.length < AI_REF_MAX_COUNT) {
            aiReferences.push(entry);
        } else {
            aiReferences[0] = entry;
        }
        window.__aiReferences = aiReferences;
        renderAiReferencePane();
        if (aiImageProvider === 'cloudflare') renderCloudflareNeuronsMeter();
        updateActionBtnForTab();
        updateGeneratedCommand();
        logToConsole(`[AI Image Studio] Loaded reference image (${entry.width}×${entry.height}, total refs: ${aiReferences.length}).`, 'success');
    }

    function renderAiReferencePane() {
        const dropzone = document.getElementById('ai-ref-dropzone');
        const emptyEl = document.getElementById('ai-ref-empty');
        const previewWrap = document.getElementById('ai-ref-preview-wrap');
        const primaryImg = document.getElementById('ai-ref-primary-img');
        const dimBadge = document.getElementById('ai-ref-dim-badge');
        const clearBtn = document.getElementById('btn-ai-clear-refs');
        const polishRefBtn = document.getElementById('btn-ai-polish-ref');
        const strip = document.getElementById('ai-ref-strip');

        const hasRef = aiReferences.length > 0;
        dropzone?.classList.toggle('has-image', hasRef);
        emptyEl?.classList.toggle('hidden', hasRef);
        previewWrap?.classList.toggle('hidden', !hasRef);
        clearBtn?.classList.toggle('hidden', !hasRef);
        polishRefBtn?.classList.toggle('hidden', !hasRef);

        if (!hasRef) {
            if (primaryImg) primaryImg.removeAttribute('src');
            if (dimBadge) dimBadge.classList.add('hidden');
            if (strip) { strip.classList.add('hidden'); strip.innerHTML = ''; }
            syncAiCompareImages();
            return;
        }

        const primary = aiReferences[0];
        if (primaryImg) primaryImg.src = primary.dataUrl;
        if (dimBadge) {
            dimBadge.textContent = `${primary.width}×${primary.height}`;
            dimBadge.classList.remove('hidden');
        }

        if (strip) {
            const thumbsHtml = aiReferences.map((ref, idx) => `
                <div class="ai-ref-thumb ${idx === 0 ? 'primary' : ''}" onclick="promoteAiReference(${idx})" title="Click to make Primary Reference (#${idx + 1}: ${ref.width}×${ref.height})">
                    <img src="${ref.dataUrl}" alt="Reference ${idx + 1}">
                    <span class="ai-ref-thumb-tag">${idx === 0 ? 'Main' : '#' + (idx + 1)}</span>
                    <button type="button" class="ai-ref-thumb-rm" onclick="event.stopPropagation(); removeAiReference(${idx})" title="Remove reference">&times;</button>
                </div>
            `).join('');
            const addTile = aiReferences.length < AI_REF_MAX_COUNT
                ? `<button type="button" class="ai-ref-add-tile" onclick="document.getElementById('ai-ref-file-input')?.click()" title="Add another reference image (up to ${AI_REF_MAX_COUNT})"><i class="fa-solid fa-plus"></i><span>Add Ref</span></button>`
                : '';
            strip.innerHTML = thumbsHtml + addTile;
            strip.classList.remove('hidden');
        }
        syncAiCompareImages();
    }

    window.promoteAiReference = function(idx) {
        if (idx <= 0 || idx >= aiReferences.length) return;
        const [picked] = aiReferences.splice(idx, 1);
        aiReferences.unshift(picked);
        window.__aiReferences = aiReferences;
        renderAiReferencePane();
    };

    window.removeAiReference = function(idx) {
        if (idx < 0 || idx >= aiReferences.length) return;
        aiReferences.splice(idx, 1);
        window.__aiReferences = aiReferences;
        renderAiReferencePane();
        if (aiImageProvider === 'cloudflare') renderCloudflareNeuronsMeter();
        updateActionBtnForTab();
        updateGeneratedCommand();
    };

    window.clearAllAiReferences = function() {
        aiReferences = [];
        window.__aiReferences = aiReferences;
        renderAiReferencePane();
        if (aiImageProvider === 'cloudflare') renderCloudflareNeuronsMeter();
        updateActionBtnForTab();
        updateGeneratedCommand();
    };

    window.pasteAiRefFromClipboard = async function() {
        if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
            showAiStageNotice('Click anywhere on this page and press <strong>Ctrl+V</strong> to paste your copied image.', 'info');
            document.getElementById('ai-ref-dropzone')?.focus();
            return;
        }
        try {
            const items = await navigator.clipboard.read();
            let found = false;
            for (const item of items) {
                const imgType = item.types.find(t => t.startsWith('image/'));
                if (imgType) {
                    const blob = await item.getType(imgType);
                    await addAiReferenceFromBlob(blob, { label: 'Clipboard' });
                    found = true;
                    break;
                }
            }
            if (!found) {
                showAiStageNotice('No image found in your clipboard. Copy an image or take a screenshot, then press <strong>Ctrl+V</strong>.', 'warn');
            } else {
                showAiStageNotice('', 'info');
            }
        } catch (err) {
            showAiStageNotice('Press <strong>Ctrl+V</strong> directly to paste your copied image (browser blocked automatic clipboard read).', 'info');
            document.getElementById('ai-ref-dropzone')?.focus();
        }
    };

    window.grabVodFrameAsAiReference = async function() {
        const html5Video = document.getElementById('direct-html5-player');
        if (html5Video && html5Video.readyState >= 2 && html5Video.videoWidth > 0) {
            try {
                const c = document.createElement('canvas');
                c.width = html5Video.videoWidth;
                c.height = html5Video.videoHeight;
                c.getContext('2d').drawImage(html5Video, 0, 0, c.width, c.height);
                const dataUrl = c.toDataURL('image/png');
                await addAiReferenceFromBlob(dataUrl, { label: 'VOD Frame' });
                showAiStageNotice('', 'info');
                return;
            } catch (e) {}
        }

        const url = getPreferredActiveUrl();
        if (!url || !/^https?:\/\//i.test(url)) {
            showAiStageNotice('Load a YouTube, Twitch, or Kick video in the VOD Clipper first to grab a frame — or just paste any image with <strong>Ctrl+V</strong>!', 'info');
            return;
        }

        const btn = document.getElementById('btn-ai-grab-vod-frame');
        const origHtml = btn ? btn.innerHTML : '';
        if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Grabbing...'; }
        try {
            const curSec = Math.floor(getPlayerCurrentTime() || parseTimestampToSeconds(document.getElementById('section-start')?.value) || 0);
            const tsStr = formatSecondsToHHMMSS(curSec);
            const res = await fetch('/api/fetch-thumbnail', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url, timestamp: tsStr, format: 'png' })
            });
            const data = await res.json();
            if (!data || !data.success || !data.thumbnailUrl) {
                throw new Error(data?.error || 'Could not capture VOD frame');
            }
            await addAiReferenceFromBlob(data.thumbnailUrl, { label: `VOD ${tsStr}` });
            showAiStageNotice('', 'info');
        } catch (err) {
            showAiStageNotice(`Could not grab VOD frame: ${escapeHtml(err.message)}`, 'error');
            logToConsole(`[AI Image Studio] VOD frame grab failed: ${err.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.innerHTML = origHtml; }
        }
    };

    function computeAiOutputDimensions() {
        const preset = document.getElementById('ai-img-size')?.value || 'match';
        if (preset !== 'match' && /^\d+x\d+$/i.test(preset)) {
            const [w, h] = preset.split('x').map(n => parseInt(n, 10));
            return { width: w, height: h };
        }
        if (aiReferences.length > 0) {
            const { width: rw, height: rh } = aiReferences[0];
            const targetArea = 1024 * 1024;
            let scale = Math.sqrt(targetArea / Math.max(1, rw * rh));
            let w = Math.round((rw * scale) / 16) * 16;
            let h = Math.round((rh * scale) / 16) * 16;
            const maxDim = 1280;
            if (w > maxDim || h > maxDim) {
                const down = maxDim / Math.max(w, h);
                w = Math.round((w * down) / 16) * 16;
                h = Math.round((h * down) / 16) * 16;
            }
            w = Math.max(512, Math.min(1280, w));
            h = Math.max(512, Math.min(1280, h));
            return { width: w, height: h };
        }
        return { width: 1024, height: 1024 };
    }

    function stopUnslothProgressPolling() {
        if (unslothProgressPollTimer) {
            clearInterval(unslothProgressPollTimer);
            unslothProgressPollTimer = null;
        }
        document.getElementById('ai-live-badge')?.classList.add('hidden');
    }

    function startUnslothProgressPolling() {
        stopUnslothProgressPolling();
        unslothLastPreviewSeq = -1;
        const { unslothUrl, apiKey } = getUnslothConfig();

        unslothProgressPollTimer = setInterval(async () => {
            if (!unslothIsGenerating) {
                stopUnslothProgressPolling();
                return;
            }
            try {
                const res = await fetch('/api/unsloth/progress', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(apiKey ? { 'x-unsloth-token': apiKey } : {})
                    },
                    body: JSON.stringify({ unslothUrl })
                });
                const prog = await res.json();
                if (!prog || !prog.success || !prog.active) return;

                const pct = Math.max(2, Math.min(99, Math.round((prog.fraction || 0) * 100)));
                const barEl = document.getElementById('ai-gen-progress-bar');
                const pctEl = document.getElementById('ai-gen-progress-pct');
                const lblEl = document.getElementById('ai-gen-progress-label');
                if (barEl) barEl.style.width = `${pct}%`;
                if (pctEl) pctEl.textContent = `${pct}%`;

                const phaseLabel = prog.message
                    || (prog.phase === 'enhance' ? 'Enhancing prompt...'
                        : prog.phase === 'encode' ? 'Encoding reference & prompt...'
                        : prog.phase === 'decode' ? 'Decoding final high-res image...'
                        : prog.total_steps > 0 ? `Denoising step ${prog.step} / ${prog.total_steps}` : 'Generating image...');
                const etaPart = (typeof prog.eta_seconds === 'number' && prog.eta_seconds > 0)
                    ? ` · ETA ${Math.ceil(prog.eta_seconds)}s`
                    : '';
                if (lblEl) {
                    lblEl.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${escapeHtml(phaseLabel + etaPart)}`;
                }

                if (prog.preview && prog.preview.startsWith('data:image/') && prog.preview_seq !== unslothLastPreviewSeq) {
                    unslothLastPreviewSeq = prog.preview_seq;
                    const resEmpty = document.getElementById('ai-result-empty');
                    const resWrap = document.getElementById('ai-result-img-wrap');
                    const resImg = document.getElementById('ai-result-img');
                    const liveBadge = document.getElementById('ai-live-badge');
                    resEmpty?.classList.add('hidden');
                    resWrap?.classList.remove('hidden');
                    liveBadge?.classList.remove('hidden');
                    if (resImg) resImg.src = prog.preview;
                }
            } catch (e) {}
        }, 750);
    }

    window.cancelUnslothGeneration = async function() {
        const { unslothUrl, apiKey, directMode } = getUnslothConfig();
        const cancelBtn = document.getElementById('btn-ai-cancel');
        if (cancelBtn) {
            cancelBtn.disabled = true;
            cancelBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Stopping...';
        }
        try {
            if (directMode) {
                await directUnslothJson(unslothUrl, '/api/inference/images/generate/cancel', {
                    method: 'POST',
                    token: apiKey
                });
            } else {
                await fetch('/api/unsloth/cancel', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(apiKey ? { 'x-unsloth-token': apiKey } : {})
                    },
                    body: JSON.stringify({ unslothUrl })
                });
            }
            logToConsole('[AI Image Studio] Requested Unsloth generation cancel...', 'info');
        } catch (e) {
        } finally {
            if (cancelBtn) {
                cancelBtn.disabled = false;
                cancelBtn.innerHTML = '<i class="fa-solid fa-stop"></i> Stop';
            }
        }
    };

    // --- Instant 0s Quick Polish Engine (Color, Contrast, Brightness & Real Pixel Unsharp Mask) ---
    const AI_POLISH_PRESETS = {
        yt_pop: { color: 38, contrast: 18, brightness: 6, sharpen: 48 },
        vivid:  { color: 62, contrast: 24, brightness: 4, sharpen: 55 },
        crisp:  { color: 14, contrast: 12, brightness: 2, sharpen: 72 }
    };
    let aiPolishSourceUrl = '';
    let aiPolishSourceImg = null;
    let aiPolishSourcePromise = null;
    let aiPolishCanvas = null;
    let aiPolishRafId = 0;
    let aiPolishPeeking = false;
    let aiActivePolishPreset = '';

    function getDefaultAiPolish() {
        return { color: 0, contrast: 0, brightness: 0, sharpen: 0 };
    }

    function readAiPolishSliders() {
        return {
            color: parseInt(document.getElementById('ai-polish-color')?.value || '0', 10) || 0,
            contrast: parseInt(document.getElementById('ai-polish-contrast')?.value || '0', 10) || 0,
            brightness: parseInt(document.getElementById('ai-polish-brightness')?.value || '0', 10) || 0,
            sharpen: parseInt(document.getElementById('ai-polish-sharpen')?.value || '0', 10) || 0
        };
    }

    function isAiPolishNeutral(p) {
        return !p || (p.color === 0 && p.contrast === 0 && p.brightness === 0 && p.sharpen === 0);
    }

    function syncAiPolishUIFromState(polish, presetId = '') {
        const p = polish || getDefaultAiPolish();
        const setSlider = (id, val, signed) => {
            const input = document.getElementById(id);
            const label = document.getElementById(`${id}-val`);
            if (input) input.value = String(val);
            if (label) label.textContent = `${signed && val > 0 ? '+' : ''}${val}%`;
        };
        setSlider('ai-polish-color', p.color, true);
        setSlider('ai-polish-contrast', p.contrast, true);
        setSlider('ai-polish-brightness', p.brightness, true);
        setSlider('ai-polish-sharpen', p.sharpen, false);

        aiActivePolishPreset = presetId;
        document.querySelectorAll('#ai-polish-panel .ai-polish-preset-btn[data-preset]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.preset === aiActivePolishPreset);
        });
    }

    function ensureAiPolishSourceImage(rawDataUrl) {
        if (!rawDataUrl) return Promise.resolve(null);
        if (aiPolishSourceUrl === rawDataUrl && aiPolishSourceImg && aiPolishSourceImg.complete) {
            return Promise.resolve(aiPolishSourceImg);
        }
        if (aiPolishSourceUrl === rawDataUrl && aiPolishSourcePromise) {
            return aiPolishSourcePromise;
        }
        aiPolishSourceUrl = rawDataUrl;
        aiPolishSourceImg = null;
        aiPolishSourcePromise = new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
                if (aiPolishSourceUrl === rawDataUrl) {
                    aiPolishSourceImg = img;
                    aiPolishSourcePromise = null;
                }
                resolve(img);
            };
            img.onerror = () => {
                if (aiPolishSourceUrl === rawDataUrl) aiPolishSourcePromise = null;
                resolve(null);
            };
            img.src = rawDataUrl;
        });
        return aiPolishSourcePromise;
    }

    function renderPolishedCanvasFromImage(img, polish) {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) return null;

        if (!aiPolishCanvas) aiPolishCanvas = document.createElement('canvas');
        if (aiPolishCanvas.width !== w) aiPolishCanvas.width = w;
        if (aiPolishCanvas.height !== h) aiPolishCanvas.height = h;

        const ctx = aiPolishCanvas.getContext('2d', { willReadFrequently: true });
        const bri = Math.max(20, 100 + (polish.brightness || 0));
        const con = Math.max(20, 100 + (polish.contrast || 0));
        const sat = Math.max(0, 100 + (polish.color || 0));

        ctx.filter = `brightness(${bri}%) contrast(${con}%) saturate(${sat}%)`;
        ctx.drawImage(img, 0, 0, w, h);
        ctx.filter = 'none';

        const sharpen = Math.max(0, Math.min(100, polish.sharpen || 0));
        if (sharpen > 0) {
            const imgData = ctx.getImageData(0, 0, w, h);
            const d = imgData.data;
            const n = w * h;
            const luma = new Uint8Array(n);
            for (let i = 0, p = 0; i < n; i++, p += 4) {
                luma[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
            }
            const amount = (sharpen / 100) * 2.4;
            for (let y = 1; y < h - 1; y++) {
                const row = y * w;
                for (let x = 1; x < w - 1; x++) {
                    const idx = row + x;
                    const avg = (luma[idx - 1] + luma[idx + 1] + luma[idx - w] + luma[idx + w]) * 0.25;
                    const diff = luma[idx] - avg;
                    if (diff > -1.5 && diff < 1.5) continue;
                    const boost = diff * amount;
                    const p = idx << 2;
                    d[p] = d[p] + boost;
                    d[p + 1] = d[p + 1] + boost;
                    d[p + 2] = d[p + 2] + boost;
                }
            }
            ctx.putImageData(imgData, 0, 0);
        }

        return aiPolishCanvas;
    }

    async function applyAiPolishRender({ lossless = false } = {}) {
        const targetItem = aiCurrentResult;
        if (!targetItem) return;
        const rawUrl = targetItem.rawDataUrl || targetItem.dataUrl;
        if (!rawUrl) return;
        targetItem.rawDataUrl = rawUrl;

        const polish = readAiPolishSliders();
        targetItem.polish = { ...polish };
        targetItem.polishPreset = aiActivePolishPreset;

        if (isAiPolishNeutral(polish)) {
            targetItem.dataUrl = rawUrl;
            targetItem.polishNeedsLossless = false;
            if (!aiPolishPeeking) {
                const imgEl = document.getElementById('ai-result-img');
                if (imgEl) imgEl.src = rawUrl;
                syncAiCompareImages();
            }
            if (lossless) renderAiHistoryStrip();
            return;
        }

        const img = await ensureAiPolishSourceImage(rawUrl);
        if (!img || aiCurrentResult !== targetItem) return;

        const canvas = renderPolishedCanvasFromImage(img, polish);
        if (!canvas) return;

        const outUrl = lossless
            ? canvas.toDataURL('image/png')
            : canvas.toDataURL('image/jpeg', 0.92);

        targetItem.dataUrl = outUrl;
        targetItem.polishNeedsLossless = !lossless;

        if (!aiPolishPeeking) {
            const imgEl = document.getElementById('ai-result-img');
            if (imgEl) imgEl.src = outUrl;
            syncAiCompareImages();
        }
        if (lossless) renderAiHistoryStrip();
    }

    async function ensurePolishedLosslessPng() {
        if (aiCurrentResult?.polishNeedsLossless) {
            await applyAiPolishRender({ lossless: true });
        }
        return aiCurrentResult?.dataUrl || '';
    }

    window.onAiPolishSliderInput = function() {
        const p = readAiPolishSliders();
        syncAiPolishUIFromState(p, '');
        if (aiPolishRafId) cancelAnimationFrame(aiPolishRafId);
        aiPolishRafId = requestAnimationFrame(() => {
            aiPolishRafId = 0;
            applyAiPolishRender({ lossless: false });
        });
    };

    window.onAiPolishSliderCommit = function() {
        if (aiPolishRafId) {
            cancelAnimationFrame(aiPolishRafId);
            aiPolishRafId = 0;
        }
        applyAiPolishRender({ lossless: true });
    };

    window.applyAiPolishPreset = function(presetId) {
        const preset = AI_POLISH_PRESETS[presetId];
        if (!preset || !aiCurrentResult) return;
        syncAiPolishUIFromState(preset, presetId);
        applyAiPolishRender({ lossless: true });
    };

    window.resetAiPolish = function() {
        if (!aiCurrentResult) return;
        syncAiPolishUIFromState(getDefaultAiPolish(), '');
        applyAiPolishRender({ lossless: true });
    };

    window.peekAiPolishOriginal = function(showRaw) {
        if (!aiCurrentResult) return;
        aiPolishPeeking = Boolean(showRaw);
        const btn = document.getElementById('btn-ai-polish-peek');
        btn?.classList.toggle('peeking', aiPolishPeeking);
        const imgEl = document.getElementById('ai-result-img');
        if (imgEl) {
            imgEl.src = aiPolishPeeking
                ? (aiCurrentResult.rawDataUrl || aiCurrentResult.dataUrl)
                : aiCurrentResult.dataUrl;
        }
    };

    window.sendRefToQuickPolish = function() {
        if (!aiReferences.length) {
            showAiStageNotice('Paste or upload an image on the left first to polish it!', 'info');
            return;
        }
        const ref = aiReferences[0];
        const entry = {
            id: `polish_${Date.now()}`,
            dataUrl: ref.dataUrl,
            rawDataUrl: ref.dataUrl,
            width: ref.width,
            height: ref.height,
            seed: null,
            steps: null,
            model: 'Quick Polish',
            workflow: 'polish',
            prompt: ref.label || 'polished_image',
            refDataUrl: ref.dataUrl,
            polish: getDefaultAiPolish(),
            polishPreset: ''
        };
        aiHistory.unshift(entry);
        if (aiHistory.length > 24) aiHistory = aiHistory.slice(0, 24);
        window.setAiStageViewMode('split');
        renderAiResultItem(entry);
        showAiStageNotice('Loaded into <strong>Quick Polish (0s)</strong> — click <strong>🔥 YT Pop</strong> or drag Color &amp; Sharpen below, then Copy or Save PNG!', 'info');
    };

    function renderAiResultItem(item) {
        if (!item.rawDataUrl) item.rawDataUrl = item.dataUrl;
        if (!item.polish) item.polish = getDefaultAiPolish();
        aiCurrentResult = item;
        aiPolishPeeking = false;
        const emptyEl = document.getElementById('ai-result-empty');
        const imgWrap = document.getElementById('ai-result-img-wrap');
        const imgEl = document.getElementById('ai-result-img');
        const dimBadge = document.getElementById('ai-result-dim-badge');
        const metaEl = document.getElementById('ai-result-meta');
        const polishPanel = document.getElementById('ai-polish-panel');
        const viewToggle = document.getElementById('ai-view-toggle');

        emptyEl?.classList.add('hidden');
        imgWrap?.classList.remove('hidden');
        polishPanel?.classList.remove('hidden');
        document.getElementById('ai-live-badge')?.classList.add('hidden');
        if (imgEl) imgEl.src = item.dataUrl;
        if (dimBadge) {
            dimBadge.textContent = `${item.width}×${item.height}`;
            dimBadge.classList.remove('hidden');
        }

        syncAiPolishUIFromState(item.polish, item.polishPreset || '');
        ensureAiPolishSourceImage(item.rawDataUrl);

        document.getElementById('btn-ai-use-as-ref')?.classList.remove('hidden');
        document.getElementById('btn-ai-copy-result')?.classList.remove('hidden');
        document.getElementById('btn-ai-download-result')?.classList.remove('hidden');
        if (viewToggle) viewToggle.classList.remove('hidden');

        if (metaEl) {
            const shortModel = (item.model || 'Unsloth').split('/').pop();
            const chips = [
                `<span class="ai-meta-chip">Model: ${escapeHtml(shortModel)}</span>`,
                `<span class="ai-meta-chip">Mode: ${escapeHtml(item.workflow || 'reference')}</span>`,
                item.seed !== null && item.seed !== undefined ? `<span class="ai-meta-chip">Seed: ${item.seed}</span>` : '',
                item.steps ? `<span class="ai-meta-chip">${item.steps} steps</span>` : '',
                item.neuronsUsed ? `<span class="ai-meta-chip">~${Math.round(item.neuronsUsed).toLocaleString()} Neurons</span>` : '',
                item.elapsedMs ? `<span class="ai-meta-chip">${(item.elapsedMs / 1000).toFixed(1)}s</span>` : ''
            ].filter(Boolean);
            metaEl.innerHTML = chips.join('');
            metaEl.classList.remove('hidden');
        }

        syncAiCompareImages();
        renderAiHistoryStrip();
    }

    function syncAiCompareImages() {
        const beforeImg = document.getElementById('ai-compare-before');
        const afterImg = document.getElementById('ai-compare-after');
        const refSrc = aiCurrentResult?.refDataUrl || aiReferences[0]?.dataUrl || '';
        const resSrc = aiCurrentResult?.dataUrl || '';
        if (beforeImg && refSrc) beforeImg.src = refSrc;
        if (afterImg && resSrc) afterImg.src = resSrc;
    }

    window.setAiStageViewMode = function(mode) {
        if (mode === 'compare' && !(aiCurrentResult?.refDataUrl || aiReferences[0]?.dataUrl)) {
            showAiStageNotice('Paste a reference image to use the Before / After comparison slider.', 'info');
            return;
        }
        aiStageViewMode = mode;
        document.querySelectorAll('.ai-view-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.view === mode);
        });
        const workspace = document.getElementById('ai-canvas-workspace');
        const compareBox = document.getElementById('ai-compare-container');
        if (mode === 'compare') {
            workspace?.classList.add('hidden');
            compareBox?.classList.remove('hidden');
            syncAiCompareImages();
        } else {
            compareBox?.classList.add('hidden');
            workspace?.classList.remove('hidden');
            workspace?.classList.toggle('view-result', mode === 'result');
            workspace?.classList.toggle('view-split', mode !== 'result');
        }
    };

    window.updateAiCompareSlider = function(val) {
        const pct = Math.max(0, Math.min(100, parseFloat(val) || 50));
        const clip = document.getElementById('ai-compare-before-clip');
        const divider = document.getElementById('ai-compare-divider');
        if (clip) clip.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
        if (divider) divider.style.left = `${pct}%`;
    };

    function renderAiHistoryStrip() {
        const sec = document.getElementById('ai-history-section');
        const strip = document.getElementById('ai-history-strip');
        const countEl = document.getElementById('ai-history-count');
        if (!sec || !strip) return;
        if (aiHistory.length === 0) {
            sec.classList.add('hidden');
            strip.innerHTML = '';
            return;
        }
        sec.classList.remove('hidden');
        if (countEl) countEl.textContent = String(aiHistory.length);
        strip.innerHTML = aiHistory.map((item, idx) => `
            <div class="ai-history-item ${aiCurrentResult && aiCurrentResult.id === item.id ? 'active' : ''}" onclick="selectAiHistoryItem(${idx})" title="${escapeHtml((item.prompt || '').slice(0, 100))}">
                <img src="${item.dataUrl}" alt="Generated image ${idx + 1}">
            </div>
        `).join('');
    }

    window.selectAiHistoryItem = function(idx) {
        const item = aiHistory[idx];
        if (!item) return;
        showAiStageNotice('', 'info');
        renderAiResultItem(item);
    };

    window.clearAiHistory = function() {
        aiHistory = [];
        renderAiHistoryStrip();
    };

    window.useGeneratedAsAiReference = async function() {
        if (!aiCurrentResult?.dataUrl) return;
        const finalUrl = await ensurePolishedLosslessPng();
        await addAiReferenceFromBlob(finalUrl, { replacePrimary: true, label: 'Previous Output' });
        window.setAiStageViewMode('split');
        showAiStageNotice('Moved generated result into <strong>Reference Image</strong> — describe your next refinement and click Generate!', 'info');
    };

    window.downloadGeneratedAiImage = async function() {
        if (!aiCurrentResult?.dataUrl) return;
        const finalUrl = await ensurePolishedLosslessPng();
        const slug = sanitizeFilename((aiCurrentResult.prompt || 'unsloth_image').slice(0, 42)) || 'unsloth_image';
        const seedTag = aiCurrentResult.seed != null ? `_s${aiCurrentResult.seed}` : '';
        const polishTag = !isAiPolishNeutral(aiCurrentResult.polish) ? '_polished' : '';
        triggerFileDownload(finalUrl, `${slug}${seedTag}${polishTag}.png`, { showReadyBar: false });
    };

    window.copyGeneratedAiImage = async function() {
        if (!aiCurrentResult?.dataUrl) return;
        try {
            const finalUrl = await ensurePolishedLosslessPng();
            const resp = await fetch(finalUrl);
            const blob = await resp.blob();
            await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
            const btn = document.getElementById('btn-ai-copy-result');
            if (btn) {
                const prev = btn.innerHTML;
                btn.innerHTML = '<i class="fa-solid fa-check" style="color:#10b981;"></i> Copied!';
                setTimeout(() => { btn.innerHTML = prev; }, 1600);
            }
            logToConsole('[AI Image Studio] Copied generated PNG to clipboard.', 'success');
        } catch (err) {
            showAiStageNotice('Could not copy image directly — use <strong>Save PNG</strong> instead.', 'warn');
        }
    };

    window.openAiLightbox = async function() {
        if (!aiCurrentResult?.dataUrl) return;
        const finalUrl = await ensurePolishedLosslessPng();
        const overlay = document.getElementById('ai-lightbox-overlay');
        const img = document.getElementById('ai-lightbox-img');
        const cap = document.getElementById('ai-lightbox-caption');
        if (img) img.src = finalUrl;
        if (cap) cap.textContent = `${aiCurrentResult.width}×${aiCurrentResult.height} · ${aiCurrentResult.workflow || 'reference'} · ${(aiCurrentResult.prompt || '').slice(0, 120)}`;
        overlay?.classList.remove('hidden');
    };

    window.closeAiLightbox = function() {
        document.getElementById('ai-lightbox-overlay')?.classList.add('hidden');
    };

    function resizeDataUrlForCloudflare(srcDataUrl, maxSide = 512) {
        return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
                const w = img.naturalWidth || img.width;
                const h = img.naturalHeight || img.height;
                if (!w || !h) return resolve(srcDataUrl);
                let tw = w;
                let th = h;
                if (Math.max(w, h) > maxSide) {
                    const sc = maxSide / Math.max(w, h);
                    tw = Math.max(64, Math.round(w * sc));
                    th = Math.max(64, Math.round(h * sc));
                }
                const c = document.createElement('canvas');
                c.width = tw;
                c.height = th;
                c.getContext('2d').drawImage(img, 0, 0, tw, th);
                resolve(c.toDataURL('image/jpeg', 0.92));
            };
            img.onerror = () => resolve(srcDataUrl);
            img.src = srcDataUrl;
        });
    }

    async function generateAiImageWithCloudflare({ prompt, workflow, width, height, stepsVal, seedVal }) {
        const { accountId, apiToken, model } = getCloudflareConfig();
        const progWrap = document.getElementById('ai-gen-progress-wrap');
        const progBar = document.getElementById('ai-gen-progress-bar');
        const progPct = document.getElementById('ai-gen-progress-pct');
        const progLbl = document.getElementById('ai-gen-progress-label');
        const genOverlay = document.getElementById('ai-generating-overlay');
        const genOverlayTxt = document.getElementById('ai-generating-overlay-text');

        showAiStageNotice('', 'info');
        if (aiStageViewMode === 'compare') window.setAiStageViewMode('split');

        const shortModel = model.split('/').pop();
        progWrap?.classList.remove('hidden');
        genOverlay?.classList.remove('hidden');
        if (genOverlayTxt) genOverlayTxt.textContent = `Generating on Cloudflare (${shortModel})...`;
        if (progBar) progBar.style.width = '18%';
        if (progPct) progPct.textContent = '18%';
        if (progLbl) {
            progLbl.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Generating on Cloudflare Workers AI (${escapeHtml(shortModel)} · ${width}×${height})...`;
        }

        let simPct = 18;
        const simTimer = setInterval(() => {
            simPct = Math.min(90, simPct + 6);
            if (progBar) progBar.style.width = `${simPct}%`;
            if (progPct) progPct.textContent = `${simPct}%`;
        }, 900);

        try {
            let initImage = null;
            const referenceImages = [];
            const rawPrimarySnapshot = (workflow !== 'txt2img' && aiReferences.length > 0) ? aiReferences[0].dataUrl : '';
            if (workflow !== 'txt2img' && aiReferences.length > 0) {
                // Cloudflare FLUX.2 docs recommend input_image_X <= 512px
                initImage = await resizeDataUrlForCloudflare(aiReferences[0].dataUrl, 512);
                for (let i = 1; i < Math.min(4, aiReferences.length); i++) {
                    referenceImages.push(await resizeDataUrlForCloudflare(aiReferences[i].dataUrl, 512));
                }
            }

            const res = await fetch('/api/cloudflare-ai/generate', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(apiToken ? { 'x-cf-token': apiToken } : {})
                },
                body: JSON.stringify({
                    accountId,
                    model,
                    prompt,
                    workflow,
                    width,
                    height,
                    steps: stepsVal === '' ? null : parseInt(stepsVal, 10),
                    seed: seedVal === '' ? -1 : parseInt(seedVal, 10),
                    initImage,
                    referenceImages
                })
            });

            const data = await res.json();
            if (data?.quota) {
                syncCfQuotaFromServer(data.quota);
            }
            if (!res.ok || !data || !data.success || !Array.isArray(data.images) || !data.images.length) {
                if (res.status === 400 || res.status === 401 || res.status === 403) {
                    window.toggleCloudflareSettings(true);
                }
                throw new Error(data?.error || `Cloudflare AI generation failed (HTTP ${res.status})`);
            }

            clearInterval(simTimer);
            const spentNeurons = data?.quota?.lastCost || estimateNextCfGenerationNeurons();
            if (!data?.quota) {
                cfNeuronsState.used = Math.min(CF_DAILY_FREE_LIMIT, cfNeuronsState.used + spentNeurons);
                saveLocalCfNeuronsState();
                renderCloudflareNeuronsMeter();
            }

            if (progBar) progBar.style.width = '100%';
            if (progPct) progPct.textContent = '100%';
            if (progLbl) progLbl.innerHTML = `<i class="fa-solid fa-check" style="color:#10b981;"></i> Generated via Cloudflare (${escapeHtml(shortModel)}) in ${(data.elapsedMs / 1000).toFixed(1)}s (~${Math.round(spentNeurons)} Neurons)!`;

            const entry = {
                ...data.images[0],
                elapsedMs: data.elapsedMs,
                neuronsUsed: spentNeurons,
                refDataUrl: rawPrimarySnapshot
            };
            aiHistory.unshift(entry);
            if (aiHistory.length > 24) aiHistory = aiHistory.slice(0, 24);
            renderAiResultItem(entry);

            if (data.workflowNotice) {
                showAiStageNotice(`<i class="fa-solid fa-circle-info"></i> ${escapeHtml(data.workflowNotice)}`, 'info');
            }
            logToConsole(`[Cloudflare AI] Generated ${shortModel} (${width}×${height}) in ${(data.elapsedMs / 1000).toFixed(1)}s.`, 'success');
        } catch (err) {
            showAiStageNotice(`<strong>Cloudflare AI error:</strong> ${escapeHtml(err.message)}`, 'error');
            logToConsole(`[Cloudflare AI Error] ${err.message}`, 'error');
        } finally {
            clearInterval(simTimer);
            genOverlay?.classList.add('hidden');
            setTimeout(() => { progWrap?.classList.add('hidden'); }, 1400);
        }
    }

    async function generateAiImageWithUnsloth() {
        const promptEl = document.getElementById('ai-img-prompt');
        const rawPrompt = (promptEl?.value || '').trim();
        const prompt = composeAiPromptWithStyle(rawPrompt);
        if (!prompt) {
            showAiStageNotice('Describe what you want to make, pick a Style Boost, or click <strong>Magic Remake</strong>!', 'error');
            promptEl?.focus();
            logToConsole('[AI Image Studio] Please enter a prompt describing what you want.', 'error');
            return;
        }

        const workflow = document.getElementById('ai-img-workflow')?.value || 'auto';
        const { width, height } = computeAiOutputDimensions();
        const stepsVal = (document.getElementById('ai-img-steps')?.value || '').trim();
        const seedVal = (document.getElementById('ai-img-seed')?.value || '-1').trim();

        if (aiImageProvider === 'cloudflare') {
            await generateAiImageWithCloudflare({ prompt, workflow, width, height, stepsVal, seedVal });
            return;
        }

        const { unslothUrl, apiKey, directMode } = getUnslothConfig();
        const strength = parseFloat(document.getElementById('ai-img-strength')?.value || '0.65');
        const negativePrompt = (document.getElementById('ai-img-negative')?.value || '').trim();
        const guidanceVal = (document.getElementById('ai-img-guidance')?.value || '').trim();
        const batchSize = parseInt(document.getElementById('ai-img-batch')?.value || '1', 10) || 1;

        const initImage = (workflow !== 'txt2img' && aiReferences.length > 0) ? aiReferences[0].dataUrl : null;
        const referenceImages = (workflow !== 'txt2img' && aiReferences.length > 1)
            ? aiReferences.slice(1).map(r => r.dataUrl)
            : [];

        const progWrap = document.getElementById('ai-gen-progress-wrap');
        const progBar = document.getElementById('ai-gen-progress-bar');
        const progPct = document.getElementById('ai-gen-progress-pct');
        const progLbl = document.getElementById('ai-gen-progress-label');
        const cancelBtn = document.getElementById('btn-ai-cancel');
        const genOverlay = document.getElementById('ai-generating-overlay');
        const genOverlayTxt = document.getElementById('ai-generating-overlay-text');

        showAiStageNotice('', 'info');
        if (aiStageViewMode === 'compare') window.setAiStageViewMode('split');

        unslothIsGenerating = true;
        unslothLastPreviewSeq = -1;
        progWrap?.classList.remove('hidden');
        cancelBtn?.classList.remove('hidden');
        genOverlay?.classList.remove('hidden');
        if (genOverlayTxt) genOverlayTxt.textContent = 'Encoding reference on Unsloth GPU...';
        if (progBar) progBar.style.width = '5%';
        if (progPct) progPct.textContent = '5%';
        if (progLbl) {
            progLbl.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Sending ${initImage ? 'reference image + prompt' : 'prompt'} (${width}×${height}) to Unsloth Studio...`;
        }

        const applyProgressEvent = (prog) => {
            if (!prog) return;
            const pct = Math.max(2, Math.min(99, Math.round((prog.fraction || 0) * 100)));
            if (progBar && prog.fraction > 0) progBar.style.width = `${pct}%`;
            if (progPct && prog.fraction > 0) progPct.textContent = `${pct}%`;

            const phaseLabel = prog.message
                || (prog.phase === 'enhance' ? 'Enhancing prompt...'
                    : prog.phase === 'encode' ? 'Encoding reference & prompt...'
                    : prog.phase === 'decode' ? 'Decoding final high-res image...'
                    : prog.total_steps > 0 ? `Denoising step ${prog.step} / ${prog.total_steps}` : 'Generating image...');
            const etaPart = (typeof prog.eta_seconds === 'number' && prog.eta_seconds > 0)
                ? ` · ETA ${Math.ceil(prog.eta_seconds)}s`
                : '';
            if (progLbl) {
                progLbl.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${escapeHtml(phaseLabel + etaPart)}`;
            }
            if (genOverlayTxt) genOverlayTxt.textContent = phaseLabel + etaPart;

            if (prog.preview && prog.preview.startsWith('data:image/') && prog.preview_seq !== unslothLastPreviewSeq) {
                unslothLastPreviewSeq = prog.preview_seq;
                const resEmpty = document.getElementById('ai-result-empty');
                const resWrap = document.getElementById('ai-result-img-wrap');
                const resImg = document.getElementById('ai-result-img');
                const liveBadge = document.getElementById('ai-live-badge');
                resEmpty?.classList.add('hidden');
                resWrap?.classList.remove('hidden');
                genOverlay?.classList.add('hidden');
                liveBadge?.classList.remove('hidden');
                if (resImg) resImg.src = prog.preview;
            }
        };

        try {
            let data = null;

            if (directMode) {
                // Direct Browser -> Local Unsloth Studio (zero proxy, zero tunnel, zero 100s timeout!)
                const stRes = await directUnslothJson(unslothUrl, '/api/inference/images/status', { token: apiKey });
                if (stRes.status === 401 || stRes.status === 403) {
                    window.toggleUnslothSettings(true);
                    throw new Error('Unsloth Studio requires authentication. Paste your sk-unsloth-... API key or sign in.');
                }
                const statusData = stRes.ok ? (stRes.data || {}) : {};
                if (!statusData.loaded) {
                    throw new Error('No image model is loaded in Unsloth Studio yet. Open Unsloth Studio → Images tab and load flux-3-image-klein, then click Generate again.');
                }

                const supportedWorkflows = Array.isArray(statusData.workflows) ? statusData.workflows : [];
                let effectiveWorkflow = 'txt2img';
                let workflowNotice = '';
                if (initImage && workflow !== 'txt2img') {
                    if (workflow === 'auto') {
                        effectiveWorkflow = supportedWorkflows.includes('reference') ? 'reference'
                            : (supportedWorkflows.includes('edit') ? 'edit' : 'img2img');
                    } else if (workflow === 'reference') {
                        if (!supportedWorkflows.length || supportedWorkflows.includes('reference')) effectiveWorkflow = 'reference';
                        else if (supportedWorkflows.includes('edit')) { effectiveWorkflow = 'edit'; workflowNotice = 'Switched to Edit workflow for this model.'; }
                        else { effectiveWorkflow = 'img2img'; workflowNotice = 'Switched to Img2Img workflow for this model.'; }
                    } else if (workflow === 'edit') {
                        if (!supportedWorkflows.length || supportedWorkflows.includes('edit')) effectiveWorkflow = 'edit';
                        else if (supportedWorkflows.includes('reference')) { effectiveWorkflow = 'reference'; workflowNotice = 'Switched to Reference workflow for this model.'; }
                        else { effectiveWorkflow = 'img2img'; workflowNotice = 'Switched to Img2Img workflow for this model.'; }
                    } else {
                        effectiveWorkflow = 'img2img';
                    }
                }

                const genPayload = {
                    prompt,
                    width,
                    height,
                    batch_size: batchSize,
                    live_preview: statusData.supports_live_preview !== false
                };
                if (negativePrompt && statusData.supports_negative_prompt !== false) genPayload.negative_prompt = negativePrompt;
                if (stepsVal !== '') genPayload.steps = parseInt(stepsVal, 10);
                if (guidanceVal !== '' && statusData.supports_guidance !== false) genPayload.guidance = parseFloat(guidanceVal);
                if (seedVal !== '') genPayload.seed = parseInt(seedVal, 10);

                if (initImage && effectiveWorkflow !== 'txt2img') {
                    genPayload.init_image = initImage;
                    if (effectiveWorkflow === 'reference' || effectiveWorkflow === 'edit') {
                        genPayload.workflow = effectiveWorkflow;
                        if (referenceImages.length > 0) genPayload.reference_images = referenceImages;
                    } else {
                        genPayload.strength = Math.min(1.0, Math.max(0.05, strength || 0.65));
                    }
                }

                const startedAt = Date.now();
                stopUnslothProgressPolling();
                unslothProgressPollTimer = setInterval(async () => {
                    if (!unslothIsGenerating) { stopUnslothProgressPolling(); return; }
                    try {
                        const pr = await directUnslothJson(unslothUrl, '/api/inference/images/generate-progress', { token: apiKey });
                        if (pr.ok && pr.data && pr.data.active) applyProgressEvent(pr.data);
                    } catch (e) {}
                }, 750);

                const genRes = await directUnslothJson(unslothUrl, '/api/inference/images/generate', {
                    method: 'POST',
                    token: apiKey,
                    body: genPayload
                });
                stopUnslothProgressPolling();

                if (genRes.status === 409) {
                    showAiStageNotice('Generation stopped.', 'info');
                    logToConsole('[AI Image Studio] Generation cancelled.', 'info');
                    return;
                }
                if (!genRes.ok) {
                    if (genRes.status === 401 || genRes.status === 403) window.toggleUnslothSettings(true);
                    throw new Error(extractUnslothError(genRes.data, `Unsloth generation failed (HTTP ${genRes.status})`));
                }

                const rawImages = Array.isArray(genRes.data?.images) ? genRes.data.images : [];
                const outImages = [];
                for (const item of rawImages) {
                    const imgPath = item.url || (item.id ? `/api/inference/images/gallery/${encodeURIComponent(item.id)}/file` : '');
                    let dataUrl = '';
                    if (imgPath) {
                        const fetchUrl = /^https?:\/\//i.test(imgPath) ? imgPath : `${unslothUrl}${imgPath.startsWith('/') ? imgPath : '/' + imgPath}`;
                        const fRes = await fetch(fetchUrl, { headers: apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {} });
                        if (fRes.ok) {
                            const blob = await fRes.blob();
                            dataUrl = await readBlobAsDataUrl(blob);
                        }
                    }
                    outImages.push({
                        id: item.id || '',
                        dataUrl,
                        width: item.width || width,
                        height: item.height || height,
                        seed: item.seed ?? null,
                        steps: item.steps ?? null,
                        guidance: item.guidance ?? null,
                        model: item.model || statusData.display_repo_id || statusData.repo_id || '',
                        workflow: item.workflow || effectiveWorkflow,
                        prompt: item.prompt || prompt
                    });
                }

                data = {
                    success: true,
                    images: outImages,
                    effectiveWorkflow,
                    workflowNotice,
                    model: statusData.display_repo_id || statusData.repo_id || '',
                    elapsedMs: Date.now() - startedAt
                };
            } else {
                const res = await fetch('/api/unsloth/generate', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(apiKey ? { 'x-unsloth-token': apiKey } : {})
                    },
                    body: JSON.stringify({
                        unslothUrl,
                        prompt,
                        negativePrompt,
                        workflow,
                        initImage,
                        referenceImages,
                        strength,
                        width,
                        height,
                        steps: stepsVal === '' ? null : parseInt(stepsVal, 10),
                        guidance: guidanceVal === '' ? null : parseFloat(guidanceVal),
                        seed: seedVal === '' ? -1 : parseInt(seedVal, 10),
                        batchSize
                    })
                });

                const contentType = String(res.headers.get('content-type') || '').toLowerCase();

                if (contentType.includes('application/x-ndjson') && res.body) {
                    const reader = res.body.getReader();
                    const decoder = new TextDecoder();
                    let buf = '';
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        buf += decoder.decode(value, { stream: true });
                        const lines = buf.split('\n');
                        buf = lines.pop();
                        for (const line of lines) {
                            const trimmed = line.trim();
                            if (!trimmed) continue;
                            let ev = null;
                            try { ev = JSON.parse(trimmed); } catch { continue; }
                            if (ev.type === 'progress') {
                                applyProgressEvent(ev);
                            } else if (ev.type === 'result') {
                                data = ev;
                            } else if (ev.type === 'error') {
                                if (ev.statusCode === 401 || ev.statusCode === 403) {
                                    window.toggleUnslothSettings(true);
                                }
                                throw new Error(ev.error || 'Unsloth generation failed');
                            }
                        }
                    }
                    if (buf.trim()) {
                        try {
                            const tail = JSON.parse(buf.trim());
                            if (tail.type === 'result') data = tail;
                            else if (tail.type === 'error') throw new Error(tail.error || 'Unsloth generation failed');
                        } catch (parseErr) {
                            if (parseErr instanceof Error && !parseErr.message.includes('JSON')) throw parseErr;
                        }
                    }
                } else {
                    data = await res.json();
                }

                if (!res.ok && !(data && data.cancelled)) {
                    if (res.status === 401 || res.status === 403) {
                        window.toggleUnslothSettings(true);
                    }
                    throw new Error(data?.error || `Unsloth generation failed (HTTP ${res.status})`);
                }
            }

            if (data?.cancelled) {
                showAiStageNotice('Generation stopped.', 'info');
                logToConsole('[AI Image Studio] Generation cancelled.', 'info');
                return;
            }

            if (!data || !data.success || !Array.isArray(data.images) || !data.images.length) {
                throw new Error(data?.error || 'Unsloth generation failed');
            }

            if (progBar) progBar.style.width = '100%';
            if (progPct) progPct.textContent = '100%';
            if (progLbl) progLbl.innerHTML = `<i class="fa-solid fa-check" style="color:#10b981;"></i> Generated ${data.images.length} image(s) in ${(data.elapsedMs / 1000).toFixed(1)}s!`;

            const primaryRefSnapshot = initImage || '';
            const createdEntries = data.images.filter(i => i.dataUrl).map((img, i) => ({
                id: img.id || `gen_${Date.now()}_${i}`,
                dataUrl: img.dataUrl,
                width: img.width || width,
                height: img.height || height,
                seed: img.seed,
                steps: img.steps,
                guidance: img.guidance,
                model: img.model || data.model || '',
                workflow: img.workflow || data.effectiveWorkflow || workflow,
                prompt: img.prompt || prompt,
                elapsedMs: data.elapsedMs,
                refDataUrl: primaryRefSnapshot
            }));

            if (!createdEntries.length) {
                throw new Error('Unsloth finished generating, but image bytes could not be retrieved.');
            }

            for (let i = createdEntries.length - 1; i >= 0; i--) {
                aiHistory.unshift(createdEntries[i]);
            }
            if (aiHistory.length > 24) aiHistory = aiHistory.slice(0, 24);

            renderAiResultItem(createdEntries[0]);

            if (data.workflowNotice) {
                showAiStageNotice(`<i class="fa-solid fa-circle-info"></i> ${escapeHtml(data.workflowNotice)}`, 'info');
            }
            logToConsole(`[AI Image Studio] Generated ${createdEntries.length} image(s) via Unsloth (${data.effectiveWorkflow}, ${(data.elapsedMs / 1000).toFixed(1)}s).`, 'success');
        } catch (err) {
            showAiStageNotice(`<strong>Generation error:</strong> ${escapeHtml(err.message)}`, 'error');
            logToConsole(`[AI Image Studio Error] ${err.message}`, 'error');
        } finally {
            unslothIsGenerating = false;
            stopUnslothProgressPolling();
            cancelBtn?.classList.add('hidden');
            genOverlay?.classList.add('hidden');
            setTimeout(() => {
                if (!unslothIsGenerating) progWrap?.classList.add('hidden');
            }, 1400);
        }
    }

    // Global Ctrl+V Image Paste Listener when AI Image Studio tab is active
    document.addEventListener('paste', async (ev) => {
        if (activeTabId !== 'tab-ai-image') return;
        const items = ev.clipboardData?.items;
        if (!items || !items.length) return;
        const imageFiles = [];
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
                const file = item.getAsFile();
                if (file) imageFiles.push(file);
            }
        }
        if (imageFiles.length === 0) return; // Let normal text paste work in prompt/inputs!
        ev.preventDefault();
        try {
            for (const f of imageFiles) {
                await addAiReferenceFromBlob(f, { label: 'Pasted' });
            }
            showAiStageNotice('', 'info');
        } catch (err) {
            showAiStageNotice(`Could not paste image: ${escapeHtml(err.message)}`, 'error');
        }
    });

    // Drag & drop + File Upload + Ctrl+Enter Prompt Submit wiring
    const aiDropzoneEl = document.getElementById('ai-ref-dropzone');
    if (aiDropzoneEl) {
        ['dragenter', 'dragover'].forEach(evt => {
            aiDropzoneEl.addEventListener(evt, (e) => {
                e.preventDefault();
                e.stopPropagation();
                aiDropzoneEl.classList.add('drag-over');
            });
        });
        ['dragleave', 'drop'].forEach(evt => {
            aiDropzoneEl.addEventListener(evt, (e) => {
                e.preventDefault();
                e.stopPropagation();
                aiDropzoneEl.classList.remove('drag-over');
            });
        });
        aiDropzoneEl.addEventListener('drop', async (e) => {
            const files = Array.from(e.dataTransfer?.files || []).filter(f => f.type.startsWith('image/'));
            for (const f of files) {
                await addAiReferenceFromBlob(f, { label: f.name });
            }
            if (files.length) showAiStageNotice('', 'info');
        });
    }

    document.getElementById('ai-ref-file-input')?.addEventListener('change', async (e) => {
        const files = Array.from(e.target.files || []).filter(f => f.type.startsWith('image/'));
        for (const f of files) {
            await addAiReferenceFromBlob(f, { label: f.name });
        }
        e.target.value = '';
        if (files.length) showAiStageNotice('', 'info');
    });

    document.getElementById('ai-img-prompt')?.addEventListener('input', () => {
        updateGeneratedCommand();
    });

    document.getElementById('ai-img-prompt')?.addEventListener('keydown', (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
            ev.preventDefault();
            if (!isTaskRunning) actionBtn?.click();
        }
    });

    document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
            const lb = document.getElementById('ai-lightbox-overlay');
            if (lb && !lb.classList.contains('hidden')) {
                window.closeAiLightbox();
            }
        }
    });

    document.getElementById('ai-img-size')?.addEventListener('change', () => {
        if (aiImageProvider === 'cloudflare') renderCloudflareNeuronsMeter();
    });

    document.getElementById('ai-img-steps')?.addEventListener('input', () => {
        if (aiImageProvider === 'cloudflare') renderCloudflareNeuronsMeter();
    });

    restoreUnslothSavedConfig();
    loadLocalCfNeuronsState();
    renderCloudflareNeuronsMeter();
    window.updateAiStrengthLabel();

    checkBackendHealth().then(() => {
        if (aiImageProvider === 'cloudflare') {
            window.checkCloudflareAiStatus(false);
        } else {
            window.checkUnslothStatus(false);
        }
    });
    updateGpuStatusUI();
    updateBatchQueueBadges();
    activateTab('tab-section-clipper');
    updateSectionDurationDisplay();
    updateActionBtnForTab();
    updateGeneratedCommand();
});
