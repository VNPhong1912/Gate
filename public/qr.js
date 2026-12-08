/**
 * Bộ tạo mã QR SVG thuần JavaScript (ISO/IEC 18004, Version 1–6, ECC Level L)
 * Hoạt động 100% offline trong mạng LAN nội bộ, không phụ thuộc CDN ngoài.
 */
(function (global) {
  // Version 1..8 ở mức sửa lỗi L (hỗ trợ tới 192 ký tự URL cho tên miền dài của Cloudflare Tunnel)
  const VERSION_TABLE = [
    null,
    { total: 26, data: 19, ecPerBlock: 7, blocks: 1, align: [] },
    { total: 44, data: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
    { total: 70, data: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
    { total: 100, data: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
    { total: 134, data: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
    { total: 172, data: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] },
    { total: 196, data: 156, ecPerBlock: 20, blocks: 2, align: [6, 22, 38] },
    { total: 242, data: 194, ecPerBlock: 24, blocks: 2, align: [6, 24, 42] },
  ];

  // Bảng GF(256) với đa thức nguyên thủy 0x11D
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
      EXP[i] = EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = new Uint8Array([1]);
    for (let i = 0; i < degree; i++) {
      const next = new Uint8Array(poly.length + 1);
      const root = EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], root);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(dataBytes, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < dataBytes.length; i++) {
      const factor = dataBytes[i] ^ rem[0];
      rem.copyWithin(0, 1);
      rem[ecLen - 1] = 0;
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  }

  function encodeDataCodewords(text) {
    const utf8 = new TextEncoder().encode(text);
    let version = 1;
    while (version <= 6 && utf8.length + 2 > VERSION_TABLE[version].data) {
      version++;
    }
    if (version > 6) {
      throw new Error('Chuỗi tạo mã QR vượt quá 134 ký tự.');
    }

    const spec = VERSION_TABLE[version];
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) {
        bits.push((val >>> i) & 1);
      }
    };

    // Byte mode indicator (0100) + 8-bit character count (cho Version 1..9)
    pushBits(0b0100, 4);
    pushBits(utf8.length, 8);
    for (let i = 0; i < utf8.length; i++) {
      pushBits(utf8[i], 8);
    }

    const maxBits = spec.data * 8;
    const terminator = Math.min(4, maxBits - bits.length);
    pushBits(0, terminator);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = new Uint8Array(spec.data);
    for (let i = 0; i < bits.length / 8; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
      dataBytes[i] = b;
    }

    const pads = [0xec, 0x11];
    let padIdx = 0;
    for (let i = bits.length / 8; i < spec.data; i++) {
      dataBytes[i] = pads[padIdx];
      padIdx ^= 1;
    }

    // Hỗ trợ chia block & đan xen (interleave) chuẩn ISO 18004 cho Version 1..8
    const numBlocks = spec.blocks || 1;
    const blockDataLen = Math.floor(spec.data / numBlocks);
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let b = 0; b < numBlocks; b++) {
      const slice = dataBytes.subarray(offset, offset + blockDataLen);
      offset += blockDataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
    }

    const full = new Uint8Array(spec.total);
    let ptr = 0;
    for (let i = 0; i < blockDataLen; i++) {
      for (let b = 0; b < numBlocks; b++) {
        full[ptr++] = dataBlocks[b][i];
      }
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (let b = 0; b < numBlocks; b++) {
        full[ptr++] = ecBlocks[b][i];
      }
    }

    return { version, spec, codewords: full };
  }

  function buildBaseMatrix(version, spec) {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, dark) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    };

    const drawFinder = (top, left) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const d = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (d === 3 || d <= 1);
          setFunc(top + dr, left + dc, dark);
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    const centers = spec.align;
    for (let i = 0; i < centers.length; i++) {
      for (let j = 0; j < centers.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
          continue;
        }
        const cr = centers[i];
        const cc = centers[j];
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const d = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(cr + dr, cc + dc, d !== 1);
          }
        }
      }
    }

    // Reserve format areas + dark module
    for (let i = 0; i < 9; i++) {
      if (i !== 6) {
        isFunc[8][i] = 1;
        isFunc[i][8] = 1;
      }
    }
    for (let i = 0; i < 8; i++) {
      isFunc[8][size - 1 - i] = 1;
      isFunc[size - 1 - i][8] = 1;
    }
    setFunc(size - 8, 8, true);

    return { size, modules, isFunc };
  }

  function writeFormatBits(modules, size, mask) {
    // ECC Level L = 01
    const data = (0b01 << 3) | mask;
    let rem = data << 10;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) {
        rem ^= 0x537 << (i - 10);
      }
    }
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (idx) => (bits >>> idx) & 1;

    // Copy 1: quanh Finder góc trên trái (bit 14 MSB -> bit 0 LSB)
    const tlCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const [r, c] = tlCoords[i];
      modules[r][c] = bit(14 - i);
    }

    // Copy 2: góc dưới trái + góc trên phải
    for (let i = 0; i < 7; i++) {
      modules[size - 1 - i][8] = bit(14 - i);
    }
    for (let i = 0; i < 8; i++) {
      modules[8][size - 8 + i] = bit(7 - i);
    }
  }

  const MASKS = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  function scoreMatrix(m, size) {
    let penalty = 0;
    for (let r = 0; r < size; r++) {
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        if (m[r][c] === m[r][c - 1]) {
          runLen++;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runLen = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        if (m[r][c] === m[r - 1][c]) {
          runLen++;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runLen = 1;
        }
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }
    return penalty;
  }

  function renderQrSvg(text, darkColor = '#13202B') {
    const { version, spec, codewords } = encodeDataCodewords(text);
    const base = buildBaseMatrix(version, spec);
    const { size, isFunc } = base;

    // Đặt luồng bit dữ liệu theo đường zíc-zắc từ góc dưới phải
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;

    for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
      if (rightCol === 6) rightCol = 5;
      for (let step = 0; step < size; step++) {
        const r = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = rightCol - dx;
          if (!isFunc[r][c]) {
            let bit = 0;
            if (bitIdx < totalBits) {
              bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
              bitIdx++;
            }
            base.modules[r][c] = bit;
          }
        }
      }
      upward = !upward;
    }

    // Chọn mặt nạ (mask) có điểm phạt thấp nhất để camera đọc nhạy nhất
    let bestMatrix = null;
    let bestScore = Infinity;

    for (let maskIdx = 0; maskIdx < 8; maskIdx++) {
      const trial = base.modules.map((row) => new Uint8Array(row));
      const fn = MASKS[maskIdx];
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!isFunc[r][c] && fn(r, c)) {
            trial[r][c] ^= 1;
          }
        }
      }
      writeFormatBits(trial, size, maskIdx);
      const sc = scoreMatrix(trial, size);
      if (sc < bestScore) {
        bestScore = sc;
        bestMatrix = trial;
      }
    }

    const margin = 3;
    const fullSize = size + margin * 2;
    let pathData = '';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (bestMatrix[r][c]) {
          pathData += `M${c + margin},${r + margin}h1v1h-1z`;
        }
      }
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fullSize} ${fullSize}" shape-rendering="crispEdges" role="img" aria-label="Mã QR mở cổng">
      <rect width="${fullSize}" height="${fullSize}" fill="#FFFFFF" rx="1.5"/>
      <path d="${pathData}" fill="${darkColor}"/>
    </svg>`;
  }

  global.renderQrSvg = renderQrSvg;
})(window);
