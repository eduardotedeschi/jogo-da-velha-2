'use strict';
/**
 * Gerador leve de QR Code (ISO/IEC 18004, modo Byte, correção de erro nível M, versões 1–10).
 * Sem dependências externas; exporta `window.renderQRCodeSvg(text)` no navegador
 * e `module.exports = { generateMatrix, renderQRCodeSvg }` no Node (para testes).
 */
(function (root) {
  // [version, totalDataBytes, ecBytesPerBlock, group1Blocks, group1Data, group2Blocks, group2Data, alignCoords]
  const VERSIONS = [
    null,
    [1,  16, 10, 1, 16, 0, 0, []],
    [2,  28, 16, 1, 28, 0, 0, [6, 18]],
    [3,  44, 26, 1, 44, 0, 0, [6, 22]],
    [4,  64, 18, 2, 32, 0, 0, [6, 26]],
    [5,  86, 24, 2, 43, 0, 0, [6, 30]],
    [6, 108, 16, 4, 27, 0, 0, [6, 34]],
    [7, 124, 18, 4, 31, 0, 0, [6, 22, 38]],
    [8, 154, 22, 2, 38, 2, 39, [6, 24, 42]],
    [9, 182, 22, 3, 36, 2, 37, [6, 26, 46]],
    [10, 216, 26, 4, 43, 1, 44, [6, 28, 50]],
  ];

  // Aritmética GF(256) com polinômio primitivo 0x11D
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = x;
    EXP[i + 255] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11D;
  }
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

  function rsGenerator(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGenerator(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      rem.copyWithin(0, 1);
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  }

  function toUtf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(str));
    const out = [];
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
    return out;
  }

  function formatBits(mask) {
    // Nível M = 00
    const data = mask & 7;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
  }

  function versionBits(ver) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    return (ver << 12) | rem;
  }

  function buildCodewords(bytes, spec) {
    const [ver, totalData, ecLen, g1n, g1d, g2n, g2d] = spec;
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4); // Modo Byte
    pushBits(bytes.length, ver <= 9 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);
    // Terminador (até 4 bits zero)
    const capBits = totalData * 8;
    const term = Math.min(4, capBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      data.push(byte);
    }
    const pads = [0xEC, 0x11];
    for (let i = 0; data.length < totalData; i++) data.push(pads[i & 1]);

    // Divide em blocos e calcula Reed-Solomon
    const blocks = [];
    let offset = 0;
    const pushGroup = (count, len) => {
      for (let i = 0; i < count; i++) {
        const slice = data.slice(offset, offset + len);
        offset += len;
        blocks.push({ data: slice, ec: rsEncode(slice, ecLen) });
      }
    };
    pushGroup(g1n, g1d);
    pushGroup(g2n, g2d);

    // Intercala dados e depois ECC
    const result = [];
    const maxData = Math.max(g1d, g2d);
    for (let i = 0; i < maxData; i++) {
      for (const blk of blocks) if (i < blk.data.length) result.push(blk.data[i]);
    }
    for (let i = 0; i < ecLen; i++) {
      for (const blk of blocks) result.push(blk.ec[i]);
    }
    return result;
  }

  function makeBaseMatrix(spec) {
    const [ver, , , , , , , align] = spec;
    const size = ver * 4 + 17;
    const grid = Array.from({ length: size }, () => new Uint8Array(size));
    const fixed = Array.from({ length: size }, () => new Uint8Array(size));

    const set = (r, c, dark) => {
      if (r >= 0 && r < size && c >= 0 && c < size) {
        grid[r][c] = dark ? 1 : 0;
        fixed[r][c] = 1;
      }
    };

    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          const on = (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          set(r, c, on);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Padrões de sincronismo (timing)
    for (let i = 8; i < size - 8; i++) {
      set(6, i, (i & 1) === 0);
      set(i, 6, (i & 1) === 0);
    }

    // Padrões de alinhamento
    for (const r of align) {
      for (const c of align) {
        if (fixed[r][c]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      }
    }

    // Reserva áreas de formato e módulo escuro fixo
    for (let i = 0; i < 9; i++) {
      if (!fixed[8][i]) fixed[8][i] = 1;
      if (!fixed[i][8]) fixed[i][8] = 1;
    }
    for (let i = 0; i < 8; i++) {
      fixed[8][size - 1 - i] = 1;
      fixed[size - 1 - i][8] = 1;
    }
    set(size - 8, 8, 1);

    // Informação de versão (versões >= 7)
    if (ver >= 7) {
      const vb = versionBits(ver);
      for (let i = 0; i < 18; i++) {
        const bit = (vb >>> i) & 1;
        const r = Math.floor(i / 3);
        const c = size - 11 + (i % 3);
        set(r, c, bit);
        set(c, r, bit);
      }
    }
    return { size, grid, fixed };
  }

  function placeData(size, grid, fixed, codewords) {
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col--; // pula coluna de timing
      for (let i = 0; i < size; i++) {
        const row = upward ? size - 1 - i : i;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (fixed[row][c]) continue;
          let dark = 0;
          if (bitIdx < totalBits) {
            dark = (codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          grid[row][c] = dark;
        }
      }
      upward = !upward;
    }
  }

  const MASKS = [
    (r, c) => ((r + c) & 1) === 0,
    (r) => (r & 1) === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0,
    (r, c) => ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0,
  ];

  function applyFormat(grid, size, mask) {
    const fb = formatBits(mask);
    for (let i = 0; i <= 5; i++) grid[i][8] = (fb >>> i) & 1;
    grid[7][8] = (fb >>> 6) & 1;
    grid[8][8] = (fb >>> 7) & 1;
    grid[8][7] = (fb >>> 8) & 1;
    for (let i = 9; i < 15; i++) grid[8][14 - i] = (fb >>> i) & 1;

    for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = (fb >>> i) & 1;
    for (let i = 8; i < 15; i++) grid[size - 15 + i][8] = (fb >>> i) & 1;
  }

  function penalty(grid, size) {
    let score = 0, dark = 0;
    for (let r = 0; r < size; r++) {
      let runC = 1, runR = 1;
      for (let c = 0; c < size; c++) {
        dark += grid[r][c];
        if (c > 0) {
          if (grid[r][c] === grid[r][c - 1]) runC++;
          else { if (runC >= 5) score += 3 + (runC - 5); runC = 1; }
          if (grid[c][r] === grid[c - 1][r]) runR++;
          else { if (runR >= 5) score += 3 + (runR - 5); runR = 1; }
        }
        if (r < size - 1 && c < size - 1) {
          const v = grid[r][c];
          if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
        }
      }
      if (runC >= 5) score += 3 + (runC - 5);
      if (runR >= 5) score += 3 + (runR - 5);
    }
    const pct = Math.abs(dark * 100 / (size * size) - 50);
    score += Math.floor(pct / 5) * 10;
    return score;
  }

  function generateMatrix(text) {
    const bytes = toUtf8Bytes(String(text));
    let spec = null;
    for (let v = 1; v < VERSIONS.length; v++) {
      const cap = VERSIONS[v][1] - (v <= 9 ? 2 : 3);
      if (bytes.length <= cap) { spec = VERSIONS[v]; break; }
    }
    if (!spec) throw new Error('Texto longo demais para o QR Code.');

    const codewords = buildCodewords(bytes, spec);
    const { size, grid, fixed } = makeBaseMatrix(spec);
    placeData(size, grid, fixed, codewords);

    let bestMask = 0, bestScore = Infinity, bestGrid = null;
    for (let m = 0; m < 8; m++) {
      const cand = grid.map((row) => row.slice());
      const fn = MASKS[m];
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!fixed[r][c] && fn(r, c)) cand[r][c] ^= 1;
        }
      }
      applyFormat(cand, size, m);
      const s = penalty(cand, size);
      if (s < bestScore) { bestScore = s; bestMask = m; bestGrid = cand; }
    }
    return bestGrid;
  }

  function renderQRCodeSvg(text, quiet = 4) {
    const matrix = generateMatrix(text);
    const size = matrix.length;
    const total = size + quiet * 2;
    let d = '';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (matrix[r][c]) d += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="QR Code do convite da sala" shape-rendering="crispEdges">` +
      `<rect width="${total}" height="${total}" fill="#ffffff"/>` +
      `<path d="${d}" fill="#000000"/>` +
      `</svg>`;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { generateMatrix, renderQRCodeSvg };
  }
  if (root) {
    root.renderQRCodeSvg = renderQRCodeSvg;
  }
})(typeof window !== 'undefined' ? window : null);
