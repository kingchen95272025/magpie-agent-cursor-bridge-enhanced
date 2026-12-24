// Minimal QR Code Model 2 encoder (byte mode, error correction level M,
// versions 1-10) used by the console's LAN access panel. Kept dependency-free
// so the control page works offline and inside Magpie's WebView.
//
// Exposes globalThis.CxQr.encode(text) -> {version, size, modules}, where
// modules[y][x] is true for dark modules (without the quiet zone). The
// algorithm follows the QR Code specification: byte-mode bit stream, Reed-
// Solomon ECC, block interleaving, function patterns, mask scoring and format
// / version bits.
(function attachQr(root) {
  'use strict';

  // Tables for error correction level M (format bits 00), versions 1-10.
  const ECC_CODEWORDS_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  const NUM_ERROR_CORRECTION_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const MIN_VERSION = 1;
  const MAX_VERSION = 10;

  function numRawDataModules(version) {
    let result = (16 * version + 128) * version + 64;
    if (version >= 2) {
      const numAlign = Math.floor(version / 7) + 2;
      result -= (25 * numAlign - 10) * numAlign - 55;
      if (version >= 7) result -= 36;
    }
    return result;
  }

  function totalCodewords(version) {
    return Math.floor(numRawDataModules(version) / 8);
  }

  function dataCodewordsFor(version) {
    return totalCodewords(version) - ECC_CODEWORDS_PER_BLOCK[version] * NUM_ERROR_CORRECTION_BLOCKS[version];
  }

  function utf8Bytes(text) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(String(text)));
    const encoded = unescape(encodeURIComponent(String(text)));
    return Array.from(encoded, (char) => char.charCodeAt(0));
  }

  function gfMul(a, b) {
    let result = 0;
    for (let i = 7; i >= 0; i -= 1) {
      result = ((result << 1) ^ ((result >>> 7) * 0x11d)) & 0xff;
      if ((b >>> i) & 1) result ^= a;
    }
    return result;
  }

  function reedSolomonDivisor(degree) {
    const result = new Uint8Array(degree);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i += 1) {
      for (let j = 0; j < result.length; j += 1) {
        result[j] = gfMul(result[j], root);
        if (j + 1 < result.length) result[j] ^= result[j + 1];
      }
      root = gfMul(root, 0x02);
    }
    return result;
  }

  function reedSolomonRemainder(data, divisor) {
    const result = new Uint8Array(divisor.length);
    for (const byte of data) {
      const factor = byte ^ result[0];
      result.copyWithin(0, 1);
      result[result.length - 1] = 0;
      for (let i = 0; i < result.length; i += 1) {
        result[i] ^= gfMul(divisor[i], factor);
      }
    }
    return result;
  }

  function chooseVersion(byteLength) {
    for (let version = MIN_VERSION; version <= MAX_VERSION; version += 1) {
      const countBits = version <= 9 ? 8 : 16;
      const needed = 4 + countBits + byteLength * 8;
      if (needed <= dataCodewordsFor(version) * 8) return version;
    }
    throw new Error('二维码内容过长');
  }

  function buildDataCodewords(bytes, version) {
    const capacityBits = dataCodewordsFor(version) * 8;
    const bits = [];
    const append = (value, length) => {
      for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
    };
    append(4, 4); // byte mode
    append(bytes.length, version <= 9 ? 8 : 16);
    for (const byte of bytes) append(byte, 8);
    const terminator = Math.min(4, capacityBits - bits.length);
    for (let i = 0; i < terminator; i += 1) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const result = [];
    for (let i = 0; i < bits.length; i += 8) {
      let value = 0;
      for (let j = 0; j < 8; j += 1) value = (value << 1) | bits[i + j];
      result.push(value);
    }
    let pad = 0;
    while (result.length < dataCodewordsFor(version)) {
      result.push(pad % 2 === 0 ? 0xec : 0x11);
      pad += 1;
    }
    return result;
  }

  function addEccAndInterleave(data, version) {
    const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[version];
    const eccLen = ECC_CODEWORDS_PER_BLOCK[version];
    const rawCount = totalCodewords(version);
    const numShortBlocks = numBlocks - (rawCount % numBlocks);
    const shortBlockLen = Math.floor(rawCount / numBlocks);
    const divisor = reedSolomonDivisor(eccLen);
    const blocks = [];
    let offset = 0;
    for (let i = 0; i < numBlocks; i += 1) {
      const dataLen = shortBlockLen - eccLen + (i < numShortBlocks ? 0 : 1);
      const blockData = data.slice(offset, offset + dataLen);
      offset += dataLen;
      blocks.push({data: blockData, ecc: reedSolomonRemainder(blockData, divisor)});
    }
    const result = [];
    const maxDataLen = shortBlockLen - eccLen + 1;
    for (let i = 0; i < maxDataLen; i += 1) {
      for (const block of blocks) {
        if (i < block.data.length) result.push(block.data[i]);
      }
    }
    for (let i = 0; i < eccLen; i += 1) {
      for (const block of blocks) result.push(block.ecc[i]);
    }
    return result;
  }

  function alignmentPositions(version) {
    if (version === 1) return [];
    const numAlign = Math.floor(version / 7) + 2;
    const last = version * 4 + 10;
    const step = Math.ceil((last - 6) / (numAlign - 1) / 2) * 2;
    const positions = [6];
    for (let i = 1; i < numAlign - 1; i += 1) positions.push(last - (numAlign - 1 - i) * step);
    positions.push(last);
    return positions;
  }

  function getBit(value, index) {
    return ((value >>> index) & 1) !== 0;
  }

  function formatBits(mask) {
    const data = mask & 7; // ECC level M has format bits 00
    let rem = data;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
  }

  function versionBits(version) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    return (version << 12) | rem;
  }

  function formatPositions(size) {
    const positions = [];
    for (let i = 0; i <= 5; i += 1) positions.push([8, i, i]);
    positions.push([8, 7, 6], [8, 8, 7], [7, 8, 8]);
    for (let i = 9; i < 15; i += 1) positions.push([14 - i, 8, i]);
    for (let i = 0; i < 8; i += 1) positions.push([size - 1 - i, 8, i]);
    for (let i = 8; i < 15; i += 1) positions.push([8, size - 15 + i, i]);
    positions.push([8, size - 8, 15]); // fixed dark module
    return positions;
  }

  function drawFormat(target, size, mask) {
    const bits = formatBits(mask);
    for (const [x, y, index] of formatPositions(size)) {
      target[y][x] = index === 15 ? true : getBit(bits, index);
    }
  }

  function maskBit(mask, x, y) {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
      case 5: return (x * y) % 2 + (x * y) % 3 === 0;
      case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
      case 7: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
      default: return false;
    }
  }

  function matchesFinder(line, start) {
    const patternA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const patternB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    let matchA = true;
    let matchB = true;
    for (let i = 0; i < 11; i += 1) {
      const dark = line[start + i] ? 1 : 0;
      if (dark !== patternA[i]) matchA = false;
      if (dark !== patternB[i]) matchB = false;
      if (!matchA && !matchB) return false;
    }
    return true;
  }

  function penaltyScore(modules, size) {
    let score = 0;
    for (let y = 0; y < size; y += 1) {
      let color = modules[y][0];
      let run = 1;
      for (let x = 1; x < size; x += 1) {
        if (modules[y][x] === color) {
          run += 1;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          color = modules[y][x];
          run = 1;
        }
      }
      const row = modules[y];
      for (let x = 0; x <= size - 11; x += 1) {
        if (matchesFinder(row, x)) score += 40;
      }
    }
    for (let x = 0; x < size; x += 1) {
      let color = modules[0][x];
      let run = 1;
      for (let y = 1; y < size; y += 1) {
        if (modules[y][x] === color) {
          run += 1;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          color = modules[y][x];
          run = 1;
        }
      }
      const column = [];
      for (let y = 0; y < size; y += 1) column.push(modules[y][x]);
      for (let y = 0; y <= size - 11; y += 1) {
        if (matchesFinder(column, y)) score += 40;
      }
    }
    let dark = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (modules[y][x]) dark += 1;
        if (y + 1 < size && x + 1 < size) {
          const color = modules[y][x];
          if (modules[y][x + 1] === color && modules[y + 1][x] === color && modules[y + 1][x + 1] === color) {
            score += 3;
          }
        }
      }
    }
    const total = size * size;
    score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
    return score;
  }

  function buildMatrix(codewords, version) {
    const size = 17 + version * 4;
    const modules = Array.from({length: size}, () => Array(size).fill(false));
    const isFunction = Array.from({length: size}, () => Array(size).fill(false));
    const setFunction = (x, y, dark) => {
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      modules[y][x] = dark;
      isFunction[y][x] = true;
    };

    const drawFinder = (cx, cy) => {
      for (let dy = -4; dy <= 4; dy += 1) {
        for (let dx = -4; dx <= 4; dx += 1) {
          const distance = Math.max(Math.abs(dx), Math.abs(dy));
          setFunction(cx + dx, cy + dy, distance !== 2 && distance !== 4);
        }
      }
    };
    drawFinder(3, 3);
    drawFinder(size - 4, 3);
    drawFinder(3, size - 4);

    for (let i = 0; i < size; i += 1) {
      if (!isFunction[6][i]) setFunction(i, 6, i % 2 === 0);
      if (!isFunction[i][6]) setFunction(6, i, i % 2 === 0);
    }

    const align = alignmentPositions(version);
    for (const cy of align) {
      for (const cx of align) {
        if ((cy === 6 && cx === 6) || (cy === 6 && cx === size - 7) || (cy === size - 7 && cx === 6)) continue;
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) {
            setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
    }

    if (version >= 7) {
      const bits = versionBits(version);
      for (let i = 0; i < 18; i += 1) {
        const bit = getBit(bits, i);
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFunction(a, b, bit);
        setFunction(b, a, bit);
      }
    }

    // Reserve and draw format modules with mask 0; the final mask is redrawn
    // after scoring, but the cells must be marked as function modules first.
    drawFormat(modules, size, 0);
    for (const [x, y] of formatPositions(size)) isFunction[y][x] = true;

    let bitIndex = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert += 1) {
        for (let j = 0; j < 2; j += 1) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (!isFunction[y][x] && bitIndex < codewords.length * 8) {
            modules[y][x] = getBit(codewords[bitIndex >>> 3], 7 - (bitIndex & 7));
            bitIndex += 1;
          }
        }
      }
    }

    let best = null;
    let bestPenalty = Infinity;
    for (let mask = 0; mask < 8; mask += 1) {
      const candidate = modules.map((row) => row.slice());
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          if (!isFunction[y][x] && maskBit(mask, x, y)) candidate[y][x] = !candidate[y][x];
        }
      }
      drawFormat(candidate, size, mask);
      const penalty = penaltyScore(candidate, size);
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        best = candidate;
      }
    }
    return best;
  }

  function encode(text) {
    const bytes = utf8Bytes(text);
    const version = chooseVersion(bytes.length);
    const data = buildDataCodewords(bytes, version);
    const codewords = addEccAndInterleave(data, version);
    const modules = buildMatrix(codewords, version);
    return {version, size: modules.length, modules};
  }

  root.CxQr = {encode};
  if (typeof module !== 'undefined' && module.exports) module.exports = root.CxQr;
})(typeof globalThis !== 'undefined' ? globalThis : this);
