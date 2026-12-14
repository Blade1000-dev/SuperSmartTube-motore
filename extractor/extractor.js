/*
 * SuperSmartTube — motore di estrazione aggiornabile
 * © 2026 Blade1000
 *
 * Logica tradotta e adattata da SmartTube / MediaServiceCore
 * (https://github.com/yuliskov/MediaServiceCore) — © 2020-present yuliskov, licenza MIT.
 *
 * Questo file gira dentro JavaScriptCore (iOS 12): niente "?.", niente "??".
 * L'app Swift fa solo le richieste HTTP; qui si decide COSA chiedere e COME leggere le risposte.
 * Quando YouTube cambia qualcosa, si aggiorna solo questo file (firmato) e l'app lo scarica da sola.
 */
var SST = (function () {
  "use strict";

  var VERSION = "0.5.0";

  // --- Client InnerTube (da MediaServiceCore: innertube/utils/Constants.kt) ---
  var CLIENTS = {
    // Client "Apple Vision": restituisce hlsManifestUrl, riproducibile da AVPlayer su iOS 12
    VISIONOS: {
      name: "VISIONOS", id: "101", version: "1.02",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      extra: { deviceMake: "Apple", deviceModel: "RealityDevice17,1", osName: "visionOS", osVersion: "26.5.23O471" }
    },
    // Client iOS: seconda scelta per l'HLS
    IOS: {
      name: "iOS", id: "5", version: "21.26.4",
      userAgent: "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      extra: { deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.3.2.22D82" }
    },
    // Client TV (TV_DOWNGRADED di SmartTube): da qui SmartTube prende i sottotitoli,
    // e con questi indirizzi le traduzioni (tlang) funzionano anche quando con iOS/VISIONOS YouTube risponde 429
    TV: {
      name: "TVHTML5", id: "7", version: "5.20260901",
      userAgent: "Mozilla/5.0 (DirectFB; Linux x86_64) Cobalt/4.13031-qa (unlike Gecko) Starboard/1",
      referer: "https://www.youtube.com/tv",
      extra: { clientScreen: "WATCH" }
    },
    // Client WEB: ricerca e video correlati
    WEB: {
      name: "WEB", id: "1", version: "2.20260907.06.00",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      extra: {}
    }
  };

  // Ordine dei client provati per la riproduzione
  var PLAYER_CLIENTS = ["VISIONOS", "IOS"];

  var API = "https://www.youtube.com/youtubei/v1/";

  // ---------------------------------------------------------------- utilità
  function extend(a, b) { for (var k in b) if (Object.prototype.hasOwnProperty.call(b, k)) a[k] = b[k]; return a; }

  function context(c, p) {
    var client = extend({
      clientName: c.name, clientVersion: c.version, userAgent: c.userAgent,
      hl: p.hl || "it", gl: p.gl || "IT", utcOffsetMinutes: 60
    }, c.extra);
    if (p.visitorData) client.visitorData = p.visitorData;
    return { client: client, user: { lockedSafetyMode: false } };
  }

  function headers(c, p) {
    var h = {
      "Content-Type": "application/json",
      "User-Agent": c.userAgent,
      "X-Youtube-Client-Name": c.id,
      "X-Youtube-Client-Version": c.version,
      "Origin": "https://www.youtube.com"
    };
    if (p.visitorData) h["X-Goog-Visitor-Id"] = p.visitorData;
    if (c.referer) { h["Referer"] = c.referer; h["Origin"] = "https://www.youtube.com"; }
    return h;
  }

  function post(endpoint, c, p, body) {
    body.context = context(c, p);
    return { url: API + endpoint + "?prettyPrint=false", method: "POST", headers: headers(c, p), body: JSON.stringify(body) };
  }

  // Testo da qualsiasi formato YouTube: simpleText, runs[], content
  function text(o) {
    if (o === null || o === undefined) return "";
    if (typeof o === "string") return o;
    if (o.simpleText) return o.simpleText;
    if (o.content) return o.content;
    if (o.runs) return o.runs.map(function (r) { return r.text || ""; }).join("");
    return "";
  }

  function lastThumb(list) {
    if (!list || !list.length) return "";
    var u = list[list.length - 1].url || "";
    return u.indexOf("//") === 0 ? "https:" + u : u;
  }

  // Parti enormi delle pagine YouTube che non servono mai (commenti, pannelli, tracciamento…):
  // saltarle rende la lettura molto più veloce (su iOS JavaScriptCore gira senza JIT)
  var SKIP = {
    frameworkUpdates: 1, engagementPanels: 1, trackingParams: 1, loggingDirectives: 1, topbar: 1,
    playerOverlays: 1, microformat: 1, accessibility: 1, accessibilityData: 1, commandMetadata: 1,
    menu: 1, overlay: 1, adSlots: 1, adPlacements: 1, playerAds: 1
  };

  // Visita ricorsiva: trova i "renderer" ovunque siano annidati.
  // Così, se YouTube sposta le sezioni, l'estrazione continua a funzionare.
  function walk(node, visit, depth) {
    if (!node || typeof node !== "object" || depth > 40) return;
    if (Array.isArray(node)) { for (var i = 0; i < node.length; i++) walk(node[i], visit, depth + 1); return; }
    for (var k in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k) || SKIP[k]) continue;
      if (visit(k, node[k]) === false) continue; // false = non scendere oltre
      walk(node[k], visit, depth + 1);
    }
  }

  // ---------------------------------------------------- lettura degli elementi
  function fromVideoRenderer(r) {
    if (!r || !r.videoId) return null;
    var badges = [];
    (r.badges || []).forEach(function (b) { var t = b.metadataBadgeRenderer && b.metadataBadgeRenderer.label; if (t) badges.push(t); });
    var duration = text(r.lengthText);
    var live = !duration && badges.join(" ").toUpperCase().indexOf("LIVE") >= 0;
    return {
      id: r.videoId,
      title: text(r.title),
      channel: text(r.ownerText || r.longBylineText || r.shortBylineText),
      duration: duration || (live ? "LIVE" : ""),
      views: text(r.shortViewCountText || r.viewCountText),
      published: text(r.publishedTimeText),
      thumb: lastThumb(r.thumbnail && r.thumbnail.thumbnails) || ("https://i.ytimg.com/vi/" + r.videoId + "/hqdefault.jpg")
    };
  }

  function fromLockup(l) {
    if (!l || l.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO" || !l.contentId) return null;
    var meta = (l.metadata && l.metadata.lockupMetadataViewModel) || {};
    var rows = (meta.metadata && meta.metadata.contentMetadataViewModel && meta.metadata.contentMetadataViewModel.metadataRows) || [];
    var parts = rows.map(function (row) {
      return (row.metadataParts || []).map(function (p) { return text(p.text); }).filter(function (s) { return s; });
    });
    var tvm = (l.contentImage && l.contentImage.thumbnailViewModel) || {};
    var duration = "";
    (tvm.overlays || []).forEach(function (o) {
      var lists = [];
      if (o.thumbnailOverlayBadgeViewModel) lists.push(o.thumbnailOverlayBadgeViewModel.thumbnailBadges || []);
      if (o.thumbnailBottomOverlayViewModel) lists.push(o.thumbnailBottomOverlayViewModel.badges || []);
      lists.forEach(function (bs) { bs.forEach(function (b) { if (!duration && b.thumbnailBadgeViewModel) duration = b.thumbnailBadgeViewModel.text || ""; }); });
    });
    var second = parts[1] || [];
    return {
      id: l.contentId,
      title: text(meta.title),
      channel: (parts[0] || [])[0] || "",
      duration: duration,
      views: second[0] || "",
      published: second[1] || "",
      thumb: lastThumb(tvm.image && tvm.image.sources) || ("https://i.ytimg.com/vi/" + l.contentId + "/hqdefault.jpg")
    };
  }

  // Canale nei risultati di ricerca (channelRenderer)
  function fromChannelRenderer(r) {
    if (!r || !r.channelId) return null;
    return {
      id: r.channelId,
      title: text(r.title),
      avatar: lastThumb(r.thumbnail && r.thumbnail.thumbnails),
      // YouTube oggi mette l'@handle in subscriberCountText e gli iscritti in videoCountText
      subtitle: [text(r.subscriberCountText), text(r.videoCountText)].filter(function (x) { return x; }).join(" · ")
    };
  }

  function collectVideos(root) {
    var out = [], seen = {}, continuation = null, channels = [];
    walk(root, function (k, v) {
      var item = null;
      if (k === "channelRenderer") { var ch = fromChannelRenderer(v); if (ch) channels.push(ch); return false; }
      if (k === "videoRenderer" || k === "compactVideoRenderer" || k === "gridVideoRenderer") item = fromVideoRenderer(v);
      else if (k === "lockupViewModel") item = fromLockup(v);
      else if (k === "continuationItemRenderer") {
        var tok = v && v.continuationEndpoint && v.continuationEndpoint.continuationCommand && v.continuationEndpoint.continuationCommand.token;
        if (tok) continuation = tok;
        return false;
      }
      if (item) { if (!seen[item.id]) { seen[item.id] = 1; out.push(item); } return false; }
      return true;
    }, 0);
    return { items: out, continuation: continuation, channels: channels };
  }

  // Intestazione del canale (nuovo pageHeaderViewModel, vecchio c4TabbedHeaderRenderer, metadati)
  function channelHeader(j, id) {
    var h = { id: id || "", title: "", avatar: "", subtitle: "" };
    walk(j.header || {}, function (k, v) {
      if (k === "pageHeaderViewModel") {
        h.title = text(v.title && v.title.dynamicTextViewModel && v.title.dynamicTextViewModel.text) || h.title;
        var av = v.image && v.image.decoratedAvatarViewModel && v.image.decoratedAvatarViewModel.avatar &&
                 v.image.decoratedAvatarViewModel.avatar.avatarViewModel && v.image.decoratedAvatarViewModel.avatar.avatarViewModel.image;
        h.avatar = lastThumb(av && av.sources) || h.avatar;
        var rows = (v.metadata && v.metadata.contentMetadataViewModel && v.metadata.contentMetadataViewModel.metadataRows) || [];
        var parts = [];
        rows.forEach(function (r) { (r.metadataParts || []).forEach(function (p) { var t = text(p.text); if (t) parts.push(t); }); });
        h.subtitle = parts.join(" · ");
        return false;
      }
      if (k === "c4TabbedHeaderRenderer") {
        h.title = text(v.title) || h.title;
        h.avatar = lastThumb(v.avatar && v.avatar.thumbnails) || h.avatar;
        h.subtitle = [text(v.channelHandleText), text(v.subscriberCountText), text(v.videosCountText)].filter(function (x) { return x; }).join(" · ");
        return false;
      }
      return true;
    }, 0);
    var m = j.metadata && j.metadata.channelMetadataRenderer;
    if (m) {
      if (!h.title) h.title = m.title || "";
      if (!h.avatar) h.avatar = lastThumb(m.avatar && m.avatar.thumbnails);
      if (!h.id) h.id = m.externalId || "";
    }
    return h;
  }

  function visitorFrom(json) {
    return (json && json.responseContext && json.responseContext.visitorData) || null;
  }

  // ------------------------------------------------- lingua e sottotitoli
  // Da MediaServiceCore: innertube/utils/PlayerResultExtensions.kt (findOriginTrack, getMergeCaptionTracks)
  function langOf(code) { return String(code || "").split(/[-_.]/)[0].toLowerCase(); }

  function readAudioTracks(sd) {
    var out = [], seen = {};
    (sd.adaptiveFormats || []).forEach(function (f) {
      var a = f.audioTrack;
      if (!a || !a.id || seen[a.id]) return;
      seen[a.id] = 1;
      var name = a.displayName || "";
      out.push({
        id: a.id, lang: langOf(a.id), name: name,
        isDefault: !!a.audioIsDefault, isAutoDubbed: !!a.isAutoDubbed,
        isOriginal: /original/i.test(name)
      });
    });
    return out;
  }

  function readCaptions(j) {
    var r = (j.captions && j.captions.playerCaptionsTracklistRenderer) || {};
    var tracks = (r.captionTracks || []).map(function (t) {
      // Il client TV dà indirizzi relativi ("/api/timedtext?..."): SmartTube li completa così (CaptionTrack.java)
      var base = t.baseUrl || "";
      if (base.indexOf("/") === 0) base = "https://www.youtube.com" + base;
      return {
        url: base, lang: langOf(t.languageCode), code: t.languageCode || "",
        name: text(t.name), kind: t.kind || "", vssId: t.vssId || "",
        isAuto: t.kind === "asr" || String(t.vssId || "").indexOf("a.") === 0,
        isDubTranscript: base.indexOf("variant=timing-optimized") >= 0,
        translatable: !!t.isTranslatable
      };
    }).filter(function (t) { return t.url; });
    var translations = (r.translationLanguages || []).map(function (l) {
      return { code: l.languageCode, lang: langOf(l.languageCode), name: text(l.languageName) };
    });
    return { tracks: tracks, translations: translations };
  }

  // Traccia "di origine": sottotitoli automatici non doppiati = lingua realmente parlata nel video
  function findOrigin(tracks, dubbedLangs) {
    var result = null;
    for (var i = 0; i < tracks.length; i++) {
      var t = tracks[i];
      if (!t.isAuto) continue;
      if (!result) result = t;
      if (!t.isDubTranscript && dubbedLangs.indexOf(t.lang) < 0) { result = t; break; }
    }
    return result || tracks[0] || null;
  }

  function languageInfo(j, sd) {
    var audio = readAudioTracks(sd);
    var caps = readCaptions(j);
    var dubbed = audio.filter(function (a) { return a.isAutoDubbed; }).map(function (a) { return a.lang; });
    var origin = findOrigin(caps.tracks, dubbed);
    var orig = audio.filter(function (a) { return a.isOriginal; })[0];
    var originalLang = orig ? orig.lang : (origin && origin.isAuto ? origin.lang : "");
    return {
      originalLang: originalLang,
      audioTracks: audio,
      captions: caps.tracks.filter(function (t) { return !t.isDubTranscript; }),
      translations: caps.translations,
      originUrl: origin ? origin.url : ""
    };
  }

  function decodeEntities(s) {
    return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ");
  }

  function vttTime(t) {
    var p = t.trim().split(":"), sec = 0;
    for (var i = 0; i < p.length; i++) sec = sec * 60 + parseFloat(p[i].replace(",", "."));
    return sec;
  }

  // WebVTT → [{s, e, t}]. Pulisce i sottotitoli automatici (parole con orari, righe ripetute, cue lampo)
  function parseVTT(body) {
    var blocks = body.replace(/\r/g, "").split(/\n\n+/), cues = [];
    blocks.forEach(function (b) {
      var lines = b.split("\n"), i = 0;
      while (i < lines.length && lines[i].indexOf("-->") < 0) i++;
      if (i >= lines.length) return;
      var tm = lines[i].split("-->");
      var s = vttTime(tm[0]), e = vttTime(tm[1].trim().split(/\s+/)[0]);
      if (!(e - s > 0.05)) return;
      var textLines = lines.slice(i + 1).map(function (l) {
        return decodeEntities(l.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
      }).filter(function (l) { return l; });
      if (!textLines.length) return;
      var prev = cues[cues.length - 1];
      // Automatici: la prima riga ripete la precedente → teniamo l'ultima riga + quella prima solo se nuova
      if (prev && textLines.length > 1 && prev.t.split("\n").pop() === textLines[0]) textLines = textLines.slice(-2);
      var t = textLines.slice(-2).join("\n");
      if (prev && prev.t === t && s - prev.e < 0.5) { prev.e = e; return; }
      cues.push({ s: s, e: e, t: t });
    });
    return cues;
  }

  function withParam(url, key, value) {
    var re = new RegExp("([?&])" + key + "=[^&]*");
    if (re.test(url)) return url.replace(re, "$1" + key + "=" + encodeURIComponent(value));
    return url + (url.indexOf("?") < 0 ? "?" : "&") + key + "=" + encodeURIComponent(value);
  }

  // ------------------------------------------------------------- richieste
  // Ogni richiesta: { url, method, headers, body }
  var requests = {
    search: function (p) {
      var body = p.continuation ? { continuation: p.continuation } : { query: p.query };
      return post("search", CLIENTS.WEB, p, body);
    },
    // Home di YouTube (FEwhat_to_watch) o tendenze (FEtrending), come in MediaServiceCore BrowseApiHelper.kt
    browse: function (p) {
      var body = p.continuation ? { continuation: p.continuation } : { browseId: p.browseId || "FEwhat_to_watch" };
      if (!p.continuation && p.browseId === "FEtrending") body.params = "6gQJRkVleHBsb3Jl";
      return post("browse", CLIENTS.WEB, p, body);
    },
    // Canale: scheda Video (params da MediaServiceCore BrowseApiHelper.kt, CHANNEL_VIDEOS)
    channel: function (p) {
      var body = p.continuation ? { continuation: p.continuation } : { browseId: p.channelId, params: "EgZ2aWRlb3PyBgQKAjoA" };
      return post("browse", CLIENTS.WEB, p, body);
    },
    next: function (p) {
      var body = p.continuation ? { continuation: p.continuation } : { videoId: p.videoId };
      return post("next", CLIENTS.WEB, p, body);
    },
    player: function (p) {
      var name = PLAYER_CLIENTS[p.attempt || 0] || PLAYER_CLIENTS[0];
      return post("player", CLIENTS[name], p, {
        videoId: p.videoId, contentCheckOk: true, racyCheckOk: true,
        playbackContext: { contentPlaybackContext: { html5Preference: "HTML5_PREF_WANTS" } }
      });
    },
    // Pagina youtube.com/tv: player TV, sessione e token (AppApi.getAppInfo di SmartTube)
    tvpage: function (p) {
      return { url: "https://www.youtube.com/tv", method: "GET", headers: { "User-Agent": CLIENTS.TV.userAgent }, body: null };
    },
    // JavaScript del player TV: da qui il signatureTimestamp
    tvplayerjs: function (p) {
      var u = p.url || "";
      if (u.indexOf("/") === 0) u = "https://www.youtube.com" + u;
      return { url: u, method: "GET", headers: { "User-Agent": CLIENTS.TV.userAgent }, body: null };
    },
    // Player TV come SmartTube (TV_DOWNGRADED): signatureTimestamp + sessione /tv + livingRoomPoTokenId
    captions: function (p) {
      var c = CLIENTS[p.client || "TV"];
      var q = extend({}, p);
      if (c === CLIENTS.TV && p.tvVisitor) q.visitorData = p.tvVisitor;
      var body = { videoId: p.videoId, contentCheckOk: true, racyCheckOk: true };
      if (c === CLIENTS.TV && p.sts) body.playbackContext = { contentPlaybackContext: { signatureTimestamp: parseInt(p.sts, 10), html5Preference: "HTML5_PREF_WANTS" } };
      var r = post("player", c, q, body);
      if (c === CLIENTS.TV) {
        var b = JSON.parse(r.body);
        if (p.lrpt) b.context.client.tvAppInfo = { livingRoomPoTokenId: p.lrpt };
        r.body = JSON.stringify(b);
        r.headers["Referer"] = "https://www.youtube.com/tv/watch#/watch?v=" + p.videoId;
      }
      return r;
    },
    // Riserva per la traduzione: traduttore Google sul testo dei sottotitoli originali
    gtranslate: function (p) {
      return {
        url: "https://translate.googleapis.com/translate_a/single?client=gtx&sl=" + encodeURIComponent(p.sl || "auto") +
             "&tl=" + encodeURIComponent(p.tl || "it") + "&dt=t&q=" + encodeURIComponent(p.q || ""),
        method: "GET", headers: { "User-Agent": "Mozilla/5.0 (iPad; CPU OS 12_5_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1.2 Mobile/15E148 Safari/604.1" }, body: null
      };
    },
    // p.url = baseUrl della traccia; p.tlang = lingua di traduzione (es. "it")
    subtitles: function (p) {
      var url = withParam(p.url, "fmt", "vtt");
      if (p.tlang) url = withParam(url, "tlang", p.tlang);
      var c = /[?&]c=TVHTML5/.test(url) ? CLIENTS.TV : CLIENTS.WEB;
      var h = { "User-Agent": c.userAgent };
      if (c.referer) h["Referer"] = c.referer;
      return { url: url, method: "GET", headers: h, body: null };
    },
    suggest: function (p) {
      return {
        url: "https://clients1.google.com/complete/search?client=youtube-lr&ds=yt&xhr=t&oe=utf-8&xssi=t" +
             "&hl=" + encodeURIComponent(p.hl || "it") + "&gl=" + encodeURIComponent((p.gl || "IT").toLowerCase()) +
             "&q=" + encodeURIComponent(p.query || ""),
        method: "GET", headers: { "User-Agent": CLIENTS.WEB.userAgent }, body: null
      };
    },
    sponsorblock: function (p) {
      var cats = JSON.stringify(p.categories || ["sponsor", "selfpromo", "interaction", "intro", "outro", "music_offtopic"]);
      return {
        url: "https://sponsor.ajay.app/api/skipSegments?videoID=" + encodeURIComponent(p.videoId) + "&categories=" + encodeURIComponent(cats),
        method: "GET", headers: {}, body: null
      };
    }
  };

  // --------------------------------------------------------------- risposte
  var parsers = {
    search: function (t) {
      var j = JSON.parse(t), r = collectVideos(j);
      r.visitorData = visitorFrom(j);
      return r;
    },
    browse: function (t) {
      var j = JSON.parse(t), r = collectVideos(j);
      r.visitorData = visitorFrom(j);
      return r;
    },
    channel: function (t, p) {
      var j = JSON.parse(t), r = collectVideos(j);
      if (!(p && p.continuation)) r.channel = channelHeader(j, p && p.channelId);
      var name = (r.channel && r.channel.title) || (p && p.channelTitle) || "";
      r.items.forEach(function (v) { if (!v.channel) v.channel = name; });
      r.visitorData = visitorFrom(j);
      return r;
    },
    next: function (t) {
      var j = JSON.parse(t);
      // Dettagli del video (titolo, canale, descrizione) se presenti
      var info = {};
      walk(j, function (k, v) {
        if (k === "videoPrimaryInfoRenderer") { info.title = text(v.title); info.views = text(v.viewCount && v.viewCount.videoViewCountRenderer && v.viewCount.videoViewCountRenderer.viewCount); info.date = text(v.dateText); return false; }
        if (k === "videoSecondaryInfoRenderer") {
          var o = (v.owner && v.owner.videoOwnerRenderer) || {};
          info.channel = text(o.title); info.subscribers = text(o.subscriberCountText);
          info.channelId = (o.navigationEndpoint && o.navigationEndpoint.browseEndpoint && o.navigationEndpoint.browseEndpoint.browseId) || "";
          info.channelAvatar = lastThumb(o.thumbnail && o.thumbnail.thumbnails);
          return false;
        }
        return true;
      }, 0);
      // Correlati: solo dalla colonna laterale, se la troviamo
      var side = j.contents && j.contents.twoColumnWatchNextResults && j.contents.twoColumnWatchNextResults.secondaryResults;
      var r = collectVideos(side || (j.onResponseReceivedEndpoints || j));
      r.info = info;
      r.visitorData = visitorFrom(j);
      return r;
    },
    player: function (t, p) {
      var j = JSON.parse(t);
      var ps = j.playabilityStatus || {}, sd = j.streamingData || {}, vd = j.videoDetails || {};
      var mp4 = null;
      // Riserva: formato "18" (360p audio+video insieme), solo se ha un URL diretto
      (sd.formats || []).forEach(function (f) { if (!mp4 && f.url && String(f.mimeType || "").indexOf("video/mp4") === 0) mp4 = f.url; });
      var attempt = (p && p.attempt) || 0;
      var ok = ps.status === "OK" && (sd.hlsManifestUrl || mp4);
      return {
        ok: !!ok,
        status: ps.status || "UNKNOWN",
        reason: ps.reason || text(ps.errorScreen && ps.errorScreen.playerErrorMessageRenderer && ps.errorScreen.playerErrorMessageRenderer.reason) || "",
        hls: sd.hlsManifestUrl || null,
        mp4: mp4,
        title: vd.title || "",
        channel: vd.author || "",
        channelId: vd.channelId || "",
        description: vd.shortDescription || "",
        lengthSeconds: parseInt(vd.lengthSeconds || "0", 10),
        isLive: !!vd.isLiveContent && !!vd.isLive,
        client: PLAYER_CLIENTS[attempt] || "",
        // Se fallisce, l'app riprova con il client successivo
        retry: !ok && attempt + 1 < PLAYER_CLIENTS.length ? attempt + 1 : null,
        language: languageInfo(j, sd),
        visitorData: visitorFrom(j)
      };
    },
    captions: function (t) {
      var j = JSON.parse(t);
      var ps = j.playabilityStatus || {};
      return { status: ps.status || "", language: languageInfo(j, j.streamingData || {}) };
    },
    tvpage: function (t) {
      function grab(re) { var m = re.exec(t); return m ? m[1] : ""; }
      return {
        playerUrl: grab(/"player_url":"(.*?)"/).replace(/\\\//g, "/"),
        tvVisitor: grab(/"visitorData":"(.*?)"/),
        lrpt: grab(/"LIVING_ROOM_PO_TOKEN_ID":"(.*?)"/).replace(/\\u003d/g, "=")
      };
    },
    tvplayerjs: function (t) {
      // Ricerca veloce senza regex sull'intero file (2,7 MB): prima indexOf, poi regex su un pezzetto
      var keys = ["signatureTimestamp", "sts:"], sts = "";
      for (var k = 0; k < keys.length && !sts; k++) {
        var i = t.indexOf(keys[k]);
        while (i >= 0 && !sts) {
          var m = /(?:signatureTimestamp|sts)\s*:\s*([0-9]{5,8})/.exec(t.substr(i, 40));
          if (m) sts = m[1]; else i = t.indexOf(keys[k], i + 1);
        }
      }
      return { sts: sts };
    },
    gtranslate: function (t) {
      var j = JSON.parse(t), out = "";
      (j[0] || []).forEach(function (seg) { if (seg && typeof seg[0] === "string") out += seg[0]; });
      return { text: out };
    },
    subtitles: function (t) {
      return { cues: parseVTT(t) };
    },
    suggest: function (t) {
      // Risposta del tipo: )]}'\n["query",[["testo",0,[..]],...],{...}]
      var s = t.indexOf("[");
      var j = JSON.parse(t.substring(s));
      var list = (j[1] || []).map(function (e) { return Array.isArray(e) ? e[0] : e; }).filter(function (x) { return typeof x === "string"; });
      return { items: list };
    },
    sponsorblock: function (t) {
      var arr = [];
      try { arr = JSON.parse(t); } catch (e) { arr = []; } // 404 = nessun segmento
      if (!Array.isArray(arr)) arr = [];
      return {
        segments: arr.filter(function (s) { return s.segment && s.segment.length === 2; })
                     .map(function (s) { return { start: s.segment[0], end: s.segment[1], category: s.category || "" }; })
      };
    }
  };

  // ------------------------------------------------------------ interfaccia
  return {
    version: VERSION,
    // Usato dall'app per verificare che uno script scaricato sia sano prima di adottarlo
    selfTest: function () {
      var r = requests.search({ query: "test" });
      var p = parsers.player(JSON.stringify({ playabilityStatus: { status: "OK" }, streamingData: { hlsManifestUrl: "https://x/y.m3u8" } }), { attempt: 0 });
      return r.method === "POST" && JSON.parse(r.body).query === "test" && p.ok === true;
    },
    request: function (kind, paramsJSON) {
      var fn = requests[kind];
      if (!fn) throw new Error("Richiesta sconosciuta: " + kind);
      return JSON.stringify(fn(JSON.parse(paramsJSON || "{}")));
    },
    parse: function (kind, body, paramsJSON) {
      var fn = parsers[kind];
      if (!fn) throw new Error("Risposta sconosciuta: " + kind);
      return JSON.stringify(fn(body, JSON.parse(paramsJSON || "{}")));
    }
  };
})();
