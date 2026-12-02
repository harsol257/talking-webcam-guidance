/*
 * core.js - ID / चेहरा जाँच का मुख्य तर्क (बिना किसी बाहरी लाइब्रेरी के)
 * ब्राउज़र में window.IDCore और Node में module.exports के रूप में उपलब्ध।
 *
 * निर्देशांक की परिभाषा:
 *  - x दाईं ओर बढ़ता है, y नीचे की ओर बढ़ता है (कैमरे की कच्ची/unmirrored फ्रेम में)
 *  - "user right" = उपयोगकर्ता का असली दायाँ हाथ। flipX=true हो तो कच्ची फ्रेम का बायाँ = उपयोगकर्ता का दायाँ
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.IDCore = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* डिफ़ॉल्ट सेटिंग्स (सब index.html में बदली जा सकती हैं)              */
  /* ------------------------------------------------------------------ */
  var DEFAULTS = {
    cardAspect: 1.586,      // ID-1 कार्ड (85.6 x 54 mm). null = कोई भी आकार
    aspectTol: 0.22,        // आकार-अनुपात में छूट (22%)
    guideWidthFrac: 0.84,   // गाइड-फ्रेम की चौड़ाई, वीडियो चौड़ाई का हिस्सा
    sizeMin: 0.85,          // कार्ड की चौड़ाई / गाइड की चौड़ाई, कम से कम
    sizeMax: 1.10,          // ... अधिकतम
    centerTolX: 0.07,       // केंद्र से अधिकतम खिसकाव (गाइड की चौड़ाई का अंश)
    centerTolY: 0.10,       // (गाइड की ऊँचाई का अंश)
    tiltTol: 4,             // घुमाव की छूट (डिग्री)
    skewTol: 0.06,          // आड़ेपन (perspective) की छूट
    minBrightness: 70,      // कार्ड पर औसत चमक (0-255) कम से कम
    glareFrac: 0.04,        // ज़्यादा-उजले पिक्सल का अधिकतम अंश
    sharpMin: 120,          // Laplacian variance की न्यूनतम सीमा
    faceSizeMin: 0.50,      // चेहरे की चौड़ाई / चौकोर की भुजा
    faceSizeMax: 0.90,
    faceCenterTolX: 0.08,
    faceCenterTolY: 0.10,
    faceRollTol: 7,         // सिर के झुकाव की छूट (डिग्री)
    faceYawTol: 0.30,       // नाक का खिसकाव / आँखों की दूरी
    faceMinBrightness: 70,
    faceMaxBrightness: 220,
    faceSideRatio: 1.6,     // चेहरे के बाएँ-दाएँ हिस्से की चमक का अनुपात
    facing: 'environment',  // 'environment' (पीछे) या 'user' (सामने)
    moveWhat: 'card',       // 'card' या 'phone' - क्या हिलाया जाएगा
    placement: 'upright'    // 'upright' (हवा में, सीधा) या 'lying' (मेज़ पर लेटा)
  };

  function settings(s) {
    var o = {};
    for (var k in DEFAULTS) o[k] = DEFAULTS[k];
    if (s) for (var k2 in s) if (s[k2] !== undefined) o[k2] = s[k2];
    return o;
  }

  var clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  var dist = function (a, b) { return Math.hypot(a.x - b.x, a.y - b.y); };

  /* ------------------------------------------------------------------ */
  /* छवि-प्रसंस्करण के छोटे औज़ार                                       */
  /* ------------------------------------------------------------------ */
  function toGray(rgba, w, h) {
    var g = new Float32Array(w * h);
    for (var i = 0, j = 0; i < g.length; i++, j += 4) {
      g[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    }
    return g;
  }

  function blur3(g, w, h) {
    var out = new Float32Array(w * h);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var s = 0, c = 0;
        for (var dy = -1; dy <= 1; dy++) {
          var yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var xx = x + dx; if (xx < 0 || xx >= w) continue;
            s += g[yy * w + xx]; c++;
          }
        }
        out[y * w + x] = s / c;
      }
    }
    return out;
  }

  function sobel(g, w, h) {
    var m = new Float32Array(w * h);
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var i = y * w + x;
        var gx = -g[i - w - 1] - 2 * g[i - 1] - g[i + w - 1] + g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1];
        var gy = -g[i - w - 1] - 2 * g[i - w] - g[i - w + 1] + g[i + w - 1] + 2 * g[i + w] + g[i + w + 1];
        m[i] = Math.abs(gx) + Math.abs(gy);
      }
    }
    return m;
  }

  // 3x3 फैलाव (dilate); सीमा के बाहर = 0
  function dilate(mask, w, h, iter) {
    var cur = mask;
    for (var n = 0; n < iter; n++) {
      var tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
      for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
        var v = cur[y * w + x];
        if (!v) { if (x > 0 && cur[y * w + x - 1]) v = 1; else if (x < w - 1 && cur[y * w + x + 1]) v = 1; }
        tmp[y * w + x] = v;
      }
      for (var y2 = 0; y2 < h; y2++) for (var x2 = 0; x2 < w; x2++) {
        var v2 = tmp[y2 * w + x2];
        if (!v2) { if (y2 > 0 && tmp[(y2 - 1) * w + x2]) v2 = 1; else if (y2 < h - 1 && tmp[(y2 + 1) * w + x2]) v2 = 1; }
        out[y2 * w + x2] = v2;
      }
      cur = out;
    }
    return cur;
  }

  // 3x3 सिकोड़ना (erode); सीमा के बाहर = 1 (ताकि फ्रेम के किनारे पर सटा हिस्सा न घटे)
  function erode(mask, w, h, iter) {
    var cur = mask;
    for (var n = 0; n < iter; n++) {
      var tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
      for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
        var v = cur[y * w + x];
        if (v) {
          if (x > 0 && !cur[y * w + x - 1]) v = 0;
          else if (x < w - 1 && !cur[y * w + x + 1]) v = 0;
        }
        tmp[y * w + x] = v;
      }
      for (var y2 = 0; y2 < h; y2++) for (var x2 = 0; x2 < w; x2++) {
        var v2 = tmp[y2 * w + x2];
        if (v2) {
          if (y2 > 0 && !tmp[(y2 - 1) * w + x2]) v2 = 0;
          else if (y2 < h - 1 && !tmp[(y2 + 1) * w + x2]) v2 = 0;
        }
        out[y2 * w + x2] = v2;
      }
      cur = out;
    }
    return cur;
  }

  // फ्रेम की सीमा से शुरू करके "बाहरी" पिक्सल भरना (edge-mask को पार किए बिना)
  function floodExterior(mask, w, h) {
    var ext = new Uint8Array(w * h);
    var stack = new Int32Array(w * h);
    var sp = 0;
    function push(i) { if (!mask[i] && !ext[i]) { ext[i] = 1; stack[sp++] = i; } }
    for (var x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (var y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (sp > 0) {
      var i = stack[--sp];
      var cx = i % w, cy = (i / w) | 0;
      if (cx > 0) push(i - 1);
      if (cx < w - 1) push(i + 1);
      if (cy > 0) push(i - w);
      if (cy < h - 1) push(i + w);
    }
    return ext;
  }

  function polyArea(p) {
    var a = 0;
    for (var i = 0; i < p.length; i++) {
      var q = p[(i + 1) % p.length];
      a += p[i].x * q.y - q.x * p[i].y;
    }
    return a / 2;
  }

  function convexHull(points) {
    var pts = points.slice().sort(function (a, b) { return a.x - b.x || a.y - b.y; });
    var uniq = [];
    for (var i = 0; i < pts.length; i++) {
      if (!i || pts[i].x !== pts[i - 1].x || pts[i].y !== pts[i - 1].y) uniq.push(pts[i]);
    }
    pts = uniq;
    if (pts.length < 3) return pts;
    function cross(o, a, b) { return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x); }
    var lower = [];
    for (var j = 0; j < pts.length; j++) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pts[j]) <= 0) lower.pop();
      lower.push(pts[j]);
    }
    var upper = [];
    for (var k = pts.length - 1; k >= 0; k--) {
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pts[k]) <= 0) upper.pop();
      upper.push(pts[k]);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper);
  }

  // हल (hull) को चार कोनों तक घटाना: सबसे कम त्रिकोण-क्षेत्रफल वाला शीर्ष बार-बार हटाना
  function simplifyTo4(poly) {
    var p = poly.slice();
    while (p.length > 4) {
      var bi = 0, bv = Infinity;
      for (var i = 0; i < p.length; i++) {
        var a = p[(i + p.length - 1) % p.length], b = p[i], c = p[(i + 1) % p.length];
        var ar = Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / 2;
        if (ar < bv) { bv = ar; bi = i; }
      }
      p.splice(bi, 1);
    }
    return p;
  }

  function fitLine(pts) {
    var n = pts.length, mx = 0, my = 0, i;
    for (i = 0; i < n; i++) { mx += pts[i].x; my += pts[i].y; }
    mx /= n; my /= n;
    var sxx = 0, syy = 0, sxy = 0;
    for (i = 0; i < n; i++) {
      var dx = pts[i].x - mx, dy = pts[i].y - my;
      sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
    }
    var ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { px: mx, py: my, dx: Math.cos(ang), dy: Math.sin(ang) };
  }

  function intersect(l1, l2) {
    var det = l1.dx * l2.dy - l1.dy * l2.dx;
    if (Math.abs(det) < 1e-6) return null;
    var t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / det;
    return { x: l1.px + t * l1.dx, y: l1.py + t * l1.dy };
  }

  // चारों भुजाओं पर सीधी रेखा बैठाकर कोनों को ठीक करना (कार्ड के गोल कोनों की भरपाई)
  function refineCorners(v, boundary, w, h) {
    var lines = [], band = Math.max(2, 0.025 * Math.min(w, h));
    for (var i = 0; i < 4; i++) {
      var a = v[i], b = v[(i + 1) % 4];
      var dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
      if (len < 3) return v;
      var ux = dx / len, uy = dy / len, sel = [];
      for (var j = 0; j < boundary.length; j++) {
        var p = boundary[j];
        var t = ((p.x - a.x) * ux + (p.y - a.y) * uy) / len;
        if (t < 0.2 || t > 0.8) continue;
        var d = Math.abs(-(p.x - a.x) * uy + (p.y - a.y) * ux);
        if (d <= band) sel.push(p);
      }
      if (sel.length < 8) return v;
      lines.push(fitLine(sel));
    }
    var out = [];
    for (var k = 0; k < 4; k++) {
      var pt = intersect(lines[(k + 3) % 4], lines[k]);
      if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return v;
      if (dist(pt, v[k]) > 0.15 * Math.max(w, h)) return v;
      out.push(pt);
    }
    return out;
  }

  // 4 बिंदुओं को [ऊपर-बायाँ, ऊपर-दायाँ, नीचे-दायाँ, नीचे-बायाँ] क्रम में रखना
  function orderQuad(pts) {
    var p = pts.slice();
    if (polyArea(p) < 0) p.reverse();       // y-नीचे में घड़ी की दिशा
    var best = 0, bestAbs = Infinity;
    for (var r = 0; r < 4; r++) {
      var a = p[r], b = p[(r + 1) % 4];
      var ang = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
      if (b.x - a.x > 0 && Math.abs(ang) < bestAbs) { bestAbs = Math.abs(ang); best = r; }
    }
    return [p[best], p[(best + 1) % 4], p[(best + 2) % 4], p[(best + 3) % 4]];
  }

  /* ------------------------------------------------------------------ */
  /* कार्ड की पहचान                                                      */
  /* ------------------------------------------------------------------ */
  // rgba: छोटी (लगभग 240 px चौड़ी) फ्रेम। लौटाता है {found, quad(0..1), conf, touches, areaFrac, reason}
  function detectCard(rgba, w, h, opt) {
    opt = opt || {};
    var edgePct = opt.edgePct || 0.88, edgeFloor = opt.edgeFloor || 45;
    var dil = opt.dilate || 2, minArea = opt.minArea || 0.06, maxArea = opt.maxArea || 0.985;

    var g = blur3(toGray(rgba, w, h), w, h);
    var mag = sobel(g, w, h);
    var hist = new Uint32Array(2200), i;
    for (i = 0; i < mag.length; i++) hist[Math.min(2199, mag[i] | 0)]++;
    var target = Math.floor(w * h * edgePct), acc = 0, tv = 0;
    for (var v = 0; v < 2200; v++) { acc += hist[v]; if (acc >= target) { tv = v; break; } }
    var thr = Math.max(edgeFloor, tv);

    var mask = new Uint8Array(w * h);
    for (i = 0; i < mag.length; i++) mask[i] = mag[i] > thr ? 1 : 0;
    mask = dilate(mask, w, h, dil);
    var ext = floodExterior(mask, w, h);
    var region = new Uint8Array(w * h);
    for (i = 0; i < region.length; i++) region[i] = ext[i] ? 0 : 1;
    region = erode(region, w, h, dil);

    // जुड़े हुए हिस्से (components) गिनना
    var label = new Int32Array(w * h), comps = [], stack = new Int32Array(w * h);
    for (var s = 0; s < region.length; s++) {
      if (!region[s] || label[s]) continue;
      var id = comps.length + 1, sp = 0, area = 0, sx = 0, sy = 0;
      var tl = false, tt = false, tr = false, tb = false;
      label[s] = id; stack[sp++] = s;
      while (sp > 0) {
        var q = stack[--sp], qx = q % w, qy = (q / w) | 0;
        area++; sx += qx; sy += qy;
        if (qx <= 1) tl = true; if (qx >= w - 2) tr = true;
        if (qy <= 1) tt = true; if (qy >= h - 2) tb = true;
        if (qx > 0 && region[q - 1] && !label[q - 1]) { label[q - 1] = id; stack[sp++] = q - 1; }
        if (qx < w - 1 && region[q + 1] && !label[q + 1]) { label[q + 1] = id; stack[sp++] = q + 1; }
        if (qy > 0 && region[q - w] && !label[q - w]) { label[q - w] = id; stack[sp++] = q - w; }
        if (qy < h - 1 && region[q + w] && !label[q + w]) { label[q + w] = id; stack[sp++] = q + w; }
      }
      comps.push({ id: id, area: area, cx: sx / area, cy: sy / area, touches: { left: tl, top: tt, right: tr, bottom: tb } });
    }

    var best = null, bestScore = -1, total = w * h;
    for (var c = 0; c < comps.length; c++) {
      var cp = comps[c], frac = cp.area / total;
      if (frac < minArea || frac > maxArea) continue;
      var dc = Math.hypot((cp.cx - w / 2) / w, (cp.cy - h / 2) / h);
      var sc = cp.area * (1 - 0.8 * dc);
      if (sc > bestScore) { bestScore = sc; best = cp; }
    }
    if (!best) return { found: false, reason: 'no-region' };

    // सीमा के बिंदु
    var boundary = [];
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var idx = y * w + x;
      if (label[idx] !== best.id) continue;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
        label[idx - 1] !== best.id || label[idx + 1] !== best.id ||
        label[idx - w] !== best.id || label[idx + w] !== best.id) boundary.push({ x: x, y: y });
    }
    var hull = convexHull(boundary);
    if (hull.length < 4) return { found: false, reason: 'small-hull' };
    var hullArea = Math.abs(polyArea(hull));
    var four = simplifyTo4(hull);
    var refined = refineCorners(four, boundary, w, h);
    var qa = Math.abs(polyArea(refined));
    var conf = hullArea > 0 ? Math.min(qa / hullArea, hullArea / qa) : 0;

    var ordered = orderQuad(refined);
    // कोणों की जाँच: 60° से 120° के बीच
    var angOK = true;
    for (var k = 0; k < 4; k++) {
      var a = ordered[(k + 3) % 4], b = ordered[k], cc = ordered[(k + 1) % 4];
      var v1x = a.x - b.x, v1y = a.y - b.y, v2x = cc.x - b.x, v2y = cc.y - b.y;
      var cosv = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) + 1e-9);
      var deg = Math.acos(clamp(cosv, -1, 1)) * 180 / Math.PI;
      if (deg < 60 || deg > 120) angOK = false;
    }

    return {
      found: true,
      quad: ordered.map(function (p) { return { x: p.x / w, y: p.y / h }; }),
      conf: conf,
      anglesOK: angOK,
      touches: best.touches,
      areaFrac: best.area / total
    };
  }

  /* ------------------------------------------------------------------ */
  /* मापन: चमक, glare, धुंधलापन                                         */
  /* ------------------------------------------------------------------ */
  // rgba में से आयत (x0,y0,x1,y1; पिक्सल) की औसत चमक और ज़्यादा-उजले पिक्सल का अंश
  function brightnessStats(rgba, w, h, x0, y0, x1, y1) {
    x0 = clamp(Math.floor(x0), 0, w - 1); x1 = clamp(Math.ceil(x1), 1, w);
    y0 = clamp(Math.floor(y0), 0, h - 1); y1 = clamp(Math.ceil(y1), 1, h);
    var sum = 0, n = 0, blown = 0;
    for (var y = y0; y < y1; y++) for (var x = x0; x < x1; x++) {
      var j = (y * w + x) * 4, r = rgba[j], g = rgba[j + 1], b = rgba[j + 2];
      var l = 0.299 * r + 0.587 * g + 0.114 * b;
      sum += l; n++;
      if (l > 245 && Math.max(r, g, b) - Math.min(r, g, b) < 25) blown++;
    }
    return { mean: n ? sum / n : 0, blownFrac: n ? blown / n : 0 };
  }

  // बाएँ और दाएँ आधे हिस्से की औसत चमक (असमान रोशनी जाँचने के लिए)
  function leftRightBrightness(rgba, w, h, x0, y0, x1, y1) {
    var mid = (x0 + x1) / 2;
    var L = brightnessStats(rgba, w, h, x0, y0, mid, y1).mean;
    var R = brightnessStats(rgba, w, h, mid, y0, x1, y1).mean;
    return { left: L, right: R, ratio: Math.max(L, R) / Math.max(1, Math.min(L, R)) };
  }

  // Laplacian का variance: जितना ज़्यादा, उतनी तस्वीर साफ़ (भीतरी 80% हिस्से पर)
  function laplacianVariance(rgba, w, h) {
    var g = toGray(rgba, w, h), mx = Math.floor(w * 0.1), my = Math.floor(h * 0.1);
    var sum = 0, sum2 = 0, n = 0;
    for (var y = my + 1; y < h - my - 1; y++) for (var x = mx + 1; x < w - mx - 1; x++) {
      var i = y * w + x;
      var l = -4 * g[i] + g[i - 1] + g[i + 1] + g[i - w] + g[i + w];
      sum += l; sum2 += l * l; n++;
    }
    if (!n) return 0;
    var mean = sum / n;
    return sum2 / n - mean * mean;
  }

  /* ------------------------------------------------------------------ */
  /* हिंदी निर्देश बनाने के सहायक                                       */
  /* ------------------------------------------------------------------ */
  function amountWord(a) { return a < 0.15 ? 'थोड़ा ' : (a > 0.4 ? 'काफ़ी ' : ''); }

  // locX > 0: वस्तु उपयोगकर्ता के दाईं ओर है। locY > 0: वस्तु तस्वीर में नीचे है।
  // नतीजा: {text, axis} या null। subject: 'card' | 'phone' | 'face'
  function moveMsg(locX, locY, tolX, tolY, subject, placement) {
    var nx = Math.abs(locX) / tolX, ny = Math.abs(locY) / tolY;
    if (nx <= 1 && ny <= 1) return null;
    var noun = subject === 'phone' ? 'फ़ोन' : (subject === 'face' ? 'चेहरे' : 'कार्ड');
    var sign = subject === 'phone' ? 1 : -1;     // फ़ोन वस्तु की ओर जाए, वस्तु उलटी दिशा में
    var dirWord, amt;
    if (nx >= ny) {
      var rightward = (locX * sign) > 0;
      dirWord = rightward ? 'दाईं ओर' : 'बाईं ओर';
      amt = amountWord(Math.abs(locX));
    } else {
      var down = (locY * sign) > 0;               // तस्वीर में नीचे की ओर
      if (placement === 'lying') dirWord = down ? 'पीछे (अपनी ओर)' : 'आगे (अपने से दूर)';
      else dirWord = down ? 'नीचे' : 'ऊपर';
      amt = amountWord(Math.abs(locY));
    }
    return { text: noun + ' को ' + amt + dirWord + ' ले जाइए।', axis: nx >= ny ? 'x' : 'y' };
  }

  function sideNames(placement) {
    return placement === 'lying'
      ? { top: 'दूर वाला', bottom: 'अपनी ओर वाला', left: 'बायाँ', right: 'दायाँ' }
      : { top: 'ऊपरी', bottom: 'निचला', left: 'बायाँ', right: 'दायाँ' };
  }

  /* ------------------------------------------------------------------ */
  /* ID कार्ड का मूल्यांकन                                              */
  /* ------------------------------------------------------------------ */
  function guideRect(W, H, s) {
    s = settings(s);
    var asp = s.cardAspect || 1.586;
    var gw = Math.min(s.guideWidthFrac * W, 0.72 * H * asp), gh = gw / asp;
    return { x: (W - gw) / 2, y: (H - gh) / 2, w: gw, h: gh };
  }

  // det: detectCard का नतीजा; extra: {brightness, blownFrac, sharpness, photo(true/false/null)}
  function evaluateCard(det, W, H, extra, sIn) {
    var s = settings(sIn); extra = extra || {};
    var flip = s.facing === 'user';
    var names = sideNames(s.placement);
    var checks = [];
    function add(id, label, ok, msg) { checks.push({ id: id, label: label, ok: ok, msg: ok === false ? msg : null }); }
    var metrics = {};

    // 1. कार्ड दिख रहा है?
    if (!det || !det.found) {
      add('found', 'कार्ड दिख रहा है', false,
        'कार्ड नहीं दिख रहा। कार्ड को कैमरे के सामने सीधा, किसी सादी सतह के सामने रखिए।');
      return finish(checks, metrics, 0);
    }
    var q = det.quad.map(function (p) { return { x: p.x * W, y: p.y * H }; });  // TL,TR,BR,BL
    var wTop = dist(q[0], q[1]), wBot = dist(q[3], q[2]);
    var hL = dist(q[0], q[3]), hR = dist(q[1], q[2]);
    var width = (wTop + wBot) / 2, height = (hL + hR) / 2;
    var aspect = width / height;
    var cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    var guide = guideRect(W, H, s);
    var tilt = (Math.atan2(q[1].y - q[0].y, q[1].x - q[0].x) + Math.atan2(q[2].y - q[3].y, q[2].x - q[3].x)) / 2 * 180 / Math.PI;
    var skewH = (wTop - wBot) / ((wTop + wBot) / 2);
    var skewV = (hL - hR) / ((hL + hR) / 2);
    var portrait = false, shapeOK = true;
    if (s.cardAspect) {
      var A = s.cardAspect, t = s.aspectTol;
      var landscapeOK = aspect >= A * (1 - t) && aspect <= A * (1 + t);
      var portraitOK = aspect >= (1 / A) * (1 - t) && aspect <= (1 / A) * (1 + t);
      portrait = !landscapeOK && portraitOK;
      shapeOK = landscapeOK || portraitOK;
    }
    var longSide = Math.max(width, height);
    var ratio = longSide / guide.w;
    metrics = { aspect: aspect, ratio: ratio, tilt: tilt, skewH: skewH, skewV: skewV, portrait: portrait,
      dx: (cx - W / 2) / guide.w, dy: (cy - H / 2) / guide.h };
    add('found', 'कार्ड दिख रहा है', true);

    // 2. चारों कोने साफ़/फ्रेम के भीतर
    var t2 = det.touches || {}, cut = [];
    var m = 0.012;
    det.quad.forEach(function (p) {
      if (p.x < m) cut.push('left'); if (p.x > 1 - m) cut.push('right');
      if (p.y < m) cut.push('top'); if (p.y > 1 - m) cut.push('bottom');
    });
    ['left', 'right', 'top', 'bottom'].forEach(function (k) { if (t2[k] && cut.indexOf(k) < 0) cut.push(k); });
    if (cut.length) {
      var txt = 'कार्ड फ्रेम से बाहर जा रहा है। ';
      if (ratio > s.sizeMax) {
        txt += s.moveWhat === 'phone' ? 'फ़ोन को कार्ड से थोड़ा दूर कीजिए।' : 'कार्ड को कैमरे से थोड़ा दूर कीजिए।';
      } else {
        var locX = (cx - W / 2) / guide.w * (flip ? -1 : 1), locY = (cy - H / 2) / guide.h;
        var mv = moveMsg(locX, locY, 0.02, 0.02, s.moveWhat, s.placement);
        txt += mv ? mv.text : 'कार्ड को बीच में लाइए।';
      }
      add('corners', 'चारों कोने फ्रेम के भीतर हैं', false, txt);
    } else if ((!shapeOK || !det.anglesOK || det.conf < 0.88) && det.areaFrac > 0.62) {
      add('corners', 'चारों कोने फ्रेम के भीतर हैं', false,
        'कार्ड फ्रेम में पूरा नहीं आ रहा। ' + (s.moveWhat === 'phone' ? 'फ़ोन को कार्ड से दूर कीजिए।' : 'कार्ड को कैमरे से दूर कीजिए।'));
    } else if (!shapeOK || !det.anglesOK || det.conf < 0.88) {
      add('corners', 'चारों कोने साफ़ दिख रहे हैं', false,
        'कार्ड के चारों कोने पूरे साफ़ नहीं दिख रहे। ' + (s.moveWhat === 'phone' ? 'फ़ोन को कार्ड से थोड़ा दूर कीजिए, ' : 'कार्ड को कैमरे से थोड़ा दूर कीजिए, ') +
        'उंगलियाँ कोनों से हटाइए और सादी पृष्ठभूमि के सामने रखिए।');
    } else add('corners', 'चारों कोने साफ़ दिख रहे हैं', true);

    // 2b. कार्ड आड़ा (landscape) है?
    if (portrait) add('orient', 'कार्ड आड़ा (landscape) रखा है', false, 'कार्ड को आड़ा रखिए, यानी लंबाई बाएँ से दाएँ।');
    else add('orient', 'कार्ड आड़ा (landscape) रखा है', true);

    // 3. आकार (दूरी)
    if (ratio < s.sizeMin) {
      add('size', 'आकार सही है (न पास, न दूर)', false,
        s.moveWhat === 'phone' ? 'फ़ोन को कार्ड के और पास लाइए।' : 'कार्ड को कैमरे के और पास लाइए।');
    } else if (ratio > s.sizeMax) {
      add('size', 'आकार सही है (न पास, न दूर)', false,
        s.moveWhat === 'phone' ? 'फ़ोन को कार्ड से थोड़ा दूर कीजिए।' : 'कार्ड को कैमरे से थोड़ा दूर कीजिए।');
    } else add('size', 'आकार सही है (न पास, न दूर)', true);

    // 4. केंद्र में
    var locX2 = metrics.dx * (flip ? -1 : 1);
    var mv2 = moveMsg(locX2, metrics.dy, s.centerTolX, s.centerTolY, s.moveWhat, s.placement);
    add('center', 'फ्रेम के बीच में है', mv2 ? false : true, mv2 ? mv2.text : null);

    if (portrait) {
      checks.push({ id: 'tilt', label: 'सीधा है (घूमा हुआ नहीं)', ok: null, msg: null });
      checks.push({ id: 'skew', label: 'सामने से सीधा है (आड़ा-तिरछा नहीं)', ok: null, msg: null });
    } else {
      // 5. घुमाव (in-plane)
      if (Math.abs(tilt) > s.tiltTol) {
        var rawRightLower = tilt > 0;
        var userRightLower = flip ? !rawRightLower : rawRightLower;
        var verb = s.placement === 'lying' ? 'थोड़ा आगे (अपने से दूर) कीजिए' : 'थोड़ा ऊपर उठाइए';
        var which = userRightLower ? names.right : names.left;
        add('tilt', 'सीधा है (घूमा हुआ नहीं)', false, 'कार्ड घूमा हुआ है। कार्ड का ' + which + ' किनारा ' + verb + '।');
      } else add('tilt', 'सीधा है (घूमा हुआ नहीं)', true);

      // 6. आड़ापन (perspective)
      var skewMsg = null;
      if (Math.abs(skewH) > s.skewTol && Math.abs(skewH) >= Math.abs(skewV)) {
        var farEdge = skewH < 0 ? names.top : names.bottom;
        skewMsg = 'कार्ड आड़ा है। कार्ड का ' + farEdge + ' किनारा कैमरे की ओर झुकाइए।';
      } else if (Math.abs(skewV) > s.skewTol) {
        var rawLeftFar = skewV < 0;
        var userLeftFar = flip ? !rawLeftFar : rawLeftFar;
        skewMsg = 'कार्ड आड़ा है। कार्ड का ' + (userLeftFar ? names.left : names.right) + ' किनारा कैमरे की ओर झुकाइए।';
      }
      add('skew', 'सामने से सीधा है (आड़ा-तिरछा नहीं)', skewMsg ? false : true, skewMsg);
    }

    // 8. रोशनी
    if (typeof extra.brightness === 'number') {
      add('light', 'रोशनी ठीक है', extra.brightness >= s.minBrightness ? true : false,
        'रोशनी कम है। कमरे की लाइट जलाइए, या कार्ड को रोशनी की ओर कीजिए।');
    }
    // 9. glare
    if (typeof extra.blownFrac === 'number') {
      add('glare', 'कार्ड पर चमक (glare) नहीं है', extra.blownFrac <= s.glareFrac ? true : false,
        'कार्ड पर चमक पड़ रही है। कार्ड का कोण थोड़ा बदलिए या रोशनी से हटाइए।');
    }
    // 10. धुंधलापन
    if (typeof extra.sharpness === 'number') {
      add('sharp', 'लिखावट साफ़ है (धुंधली नहीं)', extra.sharpness >= s.sharpMin ? true : false,
        'तस्वीर धुंधली है। फ़ोन और कार्ड को स्थिर रखिए और कुछ पल रुकिए।');
    }
    // 11. कार्ड पर फोटो
    if (extra.photo === true || extra.photo === false) {
      add('photo', 'कार्ड पर चेहरे की फोटो दिख रही है', extra.photo, 'कार्ड पर फोटो साफ़ नहीं दिख रही। फोटो वाले हिस्से से चमक या उंगली हटाइए।');
    }

    var score = 1 - clamp(Math.max(Math.abs(metrics.dx) / 0.4, Math.abs(metrics.dy) / 0.4,
      Math.abs(Math.log(ratio / 0.97)) / 0.5, Math.abs(tilt) / 20, Math.abs(skewH) / 0.3, Math.abs(skewV) / 0.3), 0, 1);
    return finish(checks, metrics, score);
  }

  /* ------------------------------------------------------------------ */
  /* चेहरे का मूल्यांकन                                                 */
  /* ------------------------------------------------------------------ */
  // faces: [{x,y,w,h (पिक्सल), kp:{eyeA:{x,y},eyeB:{x,y},nose:{x,y}} वैकल्पिक}]
  // extra: {brightness, lrRatio, sharpness}
  function evaluateFace(faces, W, H, extra, sIn) {
    var s = settings(sIn); extra = extra || {};
    var checks = [], metrics = {};
    function add(id, label, ok, msg) { checks.push({ id: id, label: label, ok: ok, msg: ok === false ? msg : null }); }

    if (!faces || !faces.length) {
      add('face', 'चेहरा दिख रहा है', false, 'चेहरा नहीं दिख रहा। चेहरे को कैमरे के सामने लाइए।');
      return finish(checks, metrics, 0);
    }
    if (faces.length > 1) {
      add('face', 'सिर्फ़ एक चेहरा दिख रहा है', false, 'एक से ज़्यादा चेहरे दिख रहे हैं। सिर्फ़ आप फ्रेम में रहिए।');
      return finish(checks, metrics, 0.1);
    }
    add('face', 'सिर्फ़ एक चेहरा दिख रहा है', true);
    var f = faces[0], side = 0.78 * Math.min(W, H);
    var cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    var ratio = f.w / side, dx = (cx - W / 2) / side, dy = (cy - H / 2) / side;
    metrics = { ratio: ratio, dx: dx, dy: dy };

    // चेहरा हमेशा कैमरे की ओर होता है, इसलिए कच्ची फ्रेम का बायाँ = उपयोगकर्ता का दायाँ
    var mv = moveMsg(-dx, dy, s.faceCenterTolX, s.faceCenterTolY, s.moveWhat === 'phone' ? 'phone' : 'face', 'upright');
    add('fcenter', 'चेहरा चौकोर के बीच में है', mv ? false : true, mv ? mv.text : null);

    if (ratio < s.faceSizeMin) {
      add('fsize', 'चेहरे का आकार सही है', false, s.moveWhat === 'phone' ? 'फ़ोन को चेहरे के और पास लाइए।' : 'थोड़ा पास आइए।');
    } else if (ratio > s.faceSizeMax) {
      add('fsize', 'चेहरे का आकार सही है', false, s.moveWhat === 'phone' ? 'फ़ोन को चेहरे से थोड़ा दूर कीजिए।' : 'थोड़ा पीछे हटिए।');
    } else add('fsize', 'चेहरे का आकार सही है', true);

    if (f.kp && f.kp.eyeA && f.kp.eyeB && f.kp.nose) {
      var eL = f.kp.eyeA.x <= f.kp.eyeB.x ? f.kp.eyeA : f.kp.eyeB;
      var eR = eL === f.kp.eyeA ? f.kp.eyeB : f.kp.eyeA;
      var roll = Math.atan2(eR.y - eL.y, eR.x - eL.x) * 180 / Math.PI;
      var eyeDist = Math.max(1, Math.hypot(eR.x - eL.x, eR.y - eL.y));
      var yaw = (f.kp.nose.x - (eL.x + eR.x) / 2) / eyeDist;
      metrics.roll = roll; metrics.yaw = yaw;
      if (Math.abs(roll) > s.faceRollTol) {
        // कच्ची फ्रेम का दायाँ आँख नीचे (roll>0) = उपयोगकर्ता का बायाँ ओर झुका
        add('froll', 'सिर सीधा है', false, 'सिर ' + (roll > 0 ? 'बाईं' : 'दाईं') + ' ओर झुका है। उसे थोड़ा सीधा कीजिए।');
      } else add('froll', 'सिर सीधा है', true);
      if (Math.abs(yaw) > s.faceYawTol) {
        add('fyaw', 'सीधे कैमरे की ओर देख रहे हैं', false,
          'चेहरा ' + (yaw > 0 ? 'बाईं' : 'दाईं') + ' ओर घूमा है। चेहरा थोड़ा ' + (yaw > 0 ? 'दाईं' : 'बाईं') + ' ओर घुमाकर सीधे कैमरे की ओर देखिए।');
      } else add('fyaw', 'सीधे कैमरे की ओर देख रहे हैं', true);
    }

    if (typeof extra.brightness === 'number') {
      var ok = extra.brightness >= s.faceMinBrightness && extra.brightness <= s.faceMaxBrightness;
      add('flight', 'चेहरे पर रोशनी ठीक है', ok,
        extra.brightness < s.faceMinBrightness ? 'रोशनी कम है। लाइट के सामने आइए।' : 'चेहरे पर बहुत तेज़ रोशनी है। थोड़ा हटकर बैठिए।');
    }
    if (typeof extra.lrRatio === 'number') {
      add('funeven', 'रोशनी दोनों ओर बराबर है', extra.lrRatio <= s.faceSideRatio ? true : false,
        'रोशनी सिर्फ़ एक तरफ़ से आ रही है। लाइट की ओर मुँह कीजिए ताकि चेहरा बराबर रोशन हो।');
    }
    if (typeof extra.sharpness === 'number') {
      add('fsharp', 'चेहरा साफ़ है (धुंधला नहीं)', extra.sharpness >= (s.faceSharpMin || 40) ? true : false,
        'चेहरा धुंधला है। फ़ोन को स्थिर रखिए और कुछ पल रुकिए।');
    }
    var score = 1 - clamp(Math.max(Math.abs(dx) / 0.4, Math.abs(dy) / 0.4, Math.abs(Math.log(ratio / 0.7)) / 0.6), 0, 1);
    return finish(checks, metrics, score);
  }

  function finish(checks, metrics, score) {
    var primary = null, ok = true, any = false;
    for (var i = 0; i < checks.length; i++) {
      if (checks[i].ok === false) { ok = false; if (!primary) primary = checks[i]; }
      if (checks[i].ok !== null) any = true;
    }
    return { ok: ok && any, primary: primary ? primary.msg : null, primaryId: primary ? primary.id : null,
      checks: checks, metrics: metrics, score: score };
  }

  // पूरी रिपोर्ट का हिंदी पाठ (बटन "पूरी रिपोर्ट सुनिए" के लिए)
  function reportText(result) {
    var good = [], bad = [];
    result.checks.forEach(function (c) {
      if (c.ok === true) good.push(c.label);
      else if (c.ok === false) bad.push(c.msg);
    });
    var t = '';
    if (!bad.length && good.length) return 'सभी जाँचें पूरी हैं। ' + good.length + ' में से ' + good.length + ' ठीक।';
    if (good.length) t += 'ठीक है: ' + good.join(', ') + '। ';
    if (bad.length) t += 'सुधार चाहिए: ' + bad.join(' ');
    return t;
  }

  return {
    DEFAULTS: DEFAULTS, settings: settings,
    detectCard: detectCard, evaluateCard: evaluateCard, evaluateFace: evaluateFace,
    guideRect: guideRect, brightnessStats: brightnessStats, leftRightBrightness: leftRightBrightness,
    laplacianVariance: laplacianVariance, reportText: reportText, moveMsg: moveMsg,
    _internals: { toGray: toGray, convexHull: convexHull, simplifyTo4: simplifyTo4, orderQuad: orderQuad, polyArea: polyArea }
  };
}));
