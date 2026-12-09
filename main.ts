//% color="#8E44AD" icon="\uf001" block="VGM Player"
namespace vgm {
    //% shim=music::queuePlayInstructions
    export function queuePlayInstructions(timeDelta: number, buf: Buffer): void { }

    // 16 x UInt16LE: [1023, 813, 646, 513, 407, 323, 257, 204, 162, 129, 102, 81, 64, 51, 41, 0]
    const ATTEN_BUF = hex`ff032d0386020102970143010101cc00a2008100660051004000330029000000`

    // 16 x UInt16LE: NES NTSC noise periods
    const NES_NOISE_BUF = hex`0400080010002000400060008000a000ca00fe007c01fc01fa02f803f207e40f`

    // 32 x UInt8: NES & GB length counter table
    const LENGTH_BUF = hex`0afe140228045006a0083c0a0e0c1a0e0c10181230146016c018481a101c201e`

    // 4 x UInt8: [11, 12, 15, 12]
    const DUTY_BUF = hex`0b0c0f0c`

    // 8 x UInt8: YM2612 carrier bitmasks per algorithm
    const YM_CARRIER_BUF = hex`080808080a0e0e0f`

    // 4 x UInt8: YM2612 operator register offsets
    const YM_OP_BUF = hex`0008040c`

    // DEFLATE / GZIP tables packed as hex
    const LEN_BASE_BUF = hex`03000400050006000700080009000a000b000d000f001100130017001b001f0023002b0033003b0043005300630073008300a300c300e3000201`
    const LEN_EXTRA_BUF = hex`0000000000000000010101010202020203030303040404040505050500`
    const DIST_BASE_BUF = hex`01000200030004000500070009000d001100190021003100410061008100c1000101810101020103010401060108010c01100118012001300140016001`
    const DIST_EXTRA_BUF = hex`000000000101020203030404050506060707080809090a0a0b0b0c0c0d0d`
    const CL_ORDER_BUF = hex`10111200080709060a050b040c030d020e010f`

    interface Instruction {
        wave: number
        freq: number
        ms: number
        vol: number
    }

    interface HuffTable {
        counts: Buffer
        symbols: Buffer
    }

    const NUM_CHANNELS = 22

    let activeLoopBuffers: Buffer[] = null
    let loopDurationMs = 0
    let nextQueueTimeMs = 0
    let isLooping = false
    let repeatLoop = true
    let loopHookRegistered = false

    // --- Pure-TS GZIP (.vgz) Decompressor ---

    function buildHuffman(lengths: Buffer, numSyms: number): HuffTable {
        let counts = pins.createBuffer(32) // 16 x UInt16LE
        for (let i = 0; i < numSyms; i++) {
            let l = lengths[i]
            if (l > 0 && l <= 15) {
                counts.setNumber(NumberFormat.UInt16LE, l * 2, counts.getNumber(NumberFormat.UInt16LE, l * 2) + 1)
            }
        }
        let offsets = pins.createBuffer(32)
        let total = 0
        for (let i = 1; i <= 15; i++) {
            offsets.setNumber(NumberFormat.UInt16LE, i * 2, total)
            total += counts.getNumber(NumberFormat.UInt16LE, i * 2)
        }
        let symbols = pins.createBuffer(Math.max(2, total * 2))
        for (let i = 0; i < numSyms; i++) {
            let l = lengths[i]
            if (l > 0 && l <= 15) {
                let off = offsets.getNumber(NumberFormat.UInt16LE, l * 2)
                symbols.setNumber(NumberFormat.UInt16LE, off * 2, i)
                offsets.setNumber(NumberFormat.UInt16LE, l * 2, off + 1)
            }
        }
        return { counts: counts, symbols: symbols }
    }

    /**
     * Decompresses a GZIP (.vgz) buffer into a raw .vgm buffer.
     * If `src` is already an uncompressed .vgm buffer, returns it unchanged.
     */
    //% blockId=vgm_decompress_vgz
    //% block="decompress VGZ %src=variables_get(song)"
    //% weight=80
    export function decompressVGZ(src: Buffer): Buffer {
        if (!src || src.length < 18) return src
        if (src[0] != 0x1F || src[1] != 0x8B || src[2] != 8) return src

        let flags = src[3]
        let bytePos = 10

        if (flags & 0x04) {
            if (bytePos + 2 > src.length) return null
            let xlen = src.getNumber(NumberFormat.UInt16LE, bytePos)
            bytePos += 2 + xlen
        }
        if (flags & 0x08) {
            while (bytePos < src.length && src[bytePos++] != 0) { }
        }
        if (flags & 0x10) {
            while (bytePos < src.length && src[bytePos++] != 0) { }
        }
        if (flags & 0x02) {
            bytePos += 2
        }

        let outSize = src.getNumber(NumberFormat.UInt32LE, src.length - 4)
        if (outSize <= 0 || outSize > 524288) return null

        let out = pins.createBuffer(outSize)
        let outPos = 0
        let bitBuf = 0
        let bitCnt = 0

        function readBits(n: number): number {
            while (bitCnt < n) {
                if (bytePos >= src.length - 8) return 0
                bitBuf |= (src[bytePos++] << bitCnt)
                bitCnt += 8
            }
            let val = bitBuf & ((1 << n) - 1)
            bitBuf >>>= n
            bitCnt -= n
            return val
        }

        function decodeSym(t: HuffTable): number {
            let code = 0
            let first = 0
            let index = 0
            for (let len = 1; len <= 15; len++) {
                code |= readBits(1)
                let count = t.counts.getNumber(NumberFormat.UInt16LE, len * 2)
                if (code - count < first) {
                    return t.symbols.getNumber(NumberFormat.UInt16LE, (index + (code - first)) * 2)
                }
                index += count
                first = (first + count) << 1
                code <<= 1
            }
            return 0
        }

        let fixedLitLens = pins.createBuffer(288)
        for (let i = 0; i <= 143; i++) fixedLitLens[i] = 8
        for (let i = 144; i <= 255; i++) fixedLitLens[i] = 9
        for (let i = 256; i <= 279; i++) fixedLitLens[i] = 7
        for (let i = 280; i <= 287; i++) fixedLitLens[i] = 8
        let fixedLit = buildHuffman(fixedLitLens, 288)

        let fixedDistLens = pins.createBuffer(32)
        fixedDistLens.fill(5)
        let fixedDist = buildHuffman(fixedDistLens, 32)

        let bfinal = 0
        while (!bfinal && outPos < outSize) {
            bfinal = readBits(1)
            let btype = readBits(2)

            if (btype == 0) {
                bitBuf = 0
                bitCnt = 0
                let len = src.getNumber(NumberFormat.UInt16LE, bytePos)
                bytePos += 4
                for (let i = 0; i < len && outPos < outSize; i++) {
                    out[outPos++] = src[bytePos++]
                }
            } else if (btype == 1 || btype == 2) {
                let litTable = fixedLit
                let distTable = fixedDist

                if (btype == 2) {
                    let hlit = readBits(5) + 257
                    let hdist = readBits(5) + 1
                    let hclen = readBits(4) + 4

                    let clLens = pins.createBuffer(19)
                    for (let i = 0; i < hclen; i++) {
                        clLens[CL_ORDER_BUF[i]] = readBits(3)
                    }
                    let clTable = buildHuffman(clLens, 19)

                    let totalCodes = hlit + hdist
                    let allLens = pins.createBuffer(totalCodes)
                    let idx = 0
                    while (idx < totalCodes) {
                        let sym = decodeSym(clTable)
                        if (sym < 16) {
                            allLens[idx++] = sym
                        } else if (sym == 16) {
                            let rep = readBits(2) + 3
                            let prev = idx > 0 ? allLens[idx - 1] : 0
                            for (let r = 0; r < rep && idx < totalCodes; r++) allLens[idx++] = prev
                        } else if (sym == 17) {
                            let rep = readBits(3) + 3
                            for (let r = 0; r < rep && idx < totalCodes; r++) allLens[idx++] = 0
                        } else if (sym == 18) {
                            let rep = readBits(7) + 11
                            for (let r = 0; r < rep && idx < totalCodes; r++) allLens[idx++] = 0
                        }
                    }

                    litTable = buildHuffman(allLens.slice(0, hlit), hlit)
                    distTable = buildHuffman(allLens.slice(hlit, hdist), hdist)
                }

                while (outPos < outSize) {
                    let sym = decodeSym(litTable)
                    if (sym < 256) {
                        out[outPos++] = sym
                    } else if (sym == 256) {
                        break
                    } else {
                        let lenIdx = sym - 257
                        let length = LEN_BASE_BUF.getNumber(NumberFormat.UInt16LE, lenIdx * 2) + readBits(LEN_EXTRA_BUF[lenIdx])
                        let distIdx = decodeSym(distTable)
                        let dist = DIST_BASE_BUF.getNumber(NumberFormat.UInt16LE, distIdx * 2) + readBits(DIST_EXTRA_BUF[distIdx])
                        for (let i = 0; i < length && outPos < outSize; i++) {
                            out[outPos] = out[outPos - dist]
                            outPos++
                        }
                    }
                }
            } else {
                return null
            }
        }

        return out
    }

    // --- Instruction Compiler & Queue Helpers ---

    function compileTracks(tracks: Instruction[][], activeChannels: Buffer): Buffer[] {
        let result: Buffer[] = []
        for (let ch = 0; ch < NUM_CHANNELS; ch++) {
            if (!activeChannels[ch]) continue
            let list = tracks[ch]
            if (!list || list.length == 0) continue

            let buf = pins.createBuffer(list.length * 12)
            for (let i = 0; i < list.length; i++) {
                let inst = list[i]
                let off = i * 12
                buf[off] = inst.wave
                buf[off + 1] = 0
                buf.setNumber(NumberFormat.UInt16LE, off + 2, inst.freq)
                buf.setNumber(NumberFormat.UInt16LE, off + 4, inst.ms)
                buf.setNumber(NumberFormat.UInt16LE, off + 6, inst.vol)
                buf.setNumber(NumberFormat.UInt16LE, off + 8, inst.vol)
                buf.setNumber(NumberFormat.UInt16LE, off + 10, inst.freq)
            }
            result.push(buf)
        }
        return result
    }
    function queueBuffers(bufs: Buffer[], timeDelta: number = 0) {
        if (!bufs) return
        for (let i = 0; i < bufs.length; i++) {
            queuePlayInstructions(timeDelta, bufs[i])
        }
    }
    /**
    * Stops VGM playback and clears any queued audio.
    */
    //% blockId=vgm_stop
    //% block="stop VGM playback"
    //% weight=90
    export function stopVGM() {
        isLooping = false
        repeatLoop = false
        activeLoopBuffers = null
        loopDurationMs = 0
        music.stopAllSounds()
    }
    /**
    * Parses and plays a VGM or VGZ buffer (supports NGP, SMS/GG, NES, Game Boy, and Genesis FM).
    * @param data VGM or VGZ binary buffer
    * @param volumeScale Master volume multiplier (0.0 to 1.0)
    * @param loop Repeat seamlessly from VGM loop point
    */
    //% blockId=vgm_play
    //% block="play VGM %data=variables_get(song) || volume %volumeScale loop %loop"
    //% volumeScale.min=0 volumeScale.max=1 volumeScale.defl=0.35
    //% loop.defl=true
    //% expandableArgumentMode="toggle"
    //% weight=100
    export function playVGM(data: Buffer, volumeScale: number = 0.35, loop: boolean = true) {
        stopVGM()
        if (!data || data.length < 18) return
        data = decompressVGZ(data)
        if (!data || data.length < 0x40) return
        // 1. Read VGM Header
        let vgmVersion = data.getNumber(NumberFormat.UInt32LE, 0x08)
        let dataOffset = 0x40
        if (vgmVersion >= 0x150) {
            let relOffset = data.getNumber(NumberFormat.UInt32LE, 0x34)
            if (relOffset != 0) dataOffset = 0x34 + relOffset
        }
        let rawSnClock = data.getNumber(NumberFormat.UInt32LE, 0x0C)
        let isT6W28 = (rawSnClock & 0x80000000) != 0
        let snClock = rawSnClock & 0x3FFFFFFF
        if (snClock == 0) snClock = isT6W28 ? 3072000 : 3579545
        let ymClock = data.getNumber(NumberFormat.UInt32LE, 0x2C) & 0x3FFFFFFF
        if (ymClock == 0) ymClock = 7670454
        let gbClock = (vgmVersion >= 0x161 && dataOffset >= 0x84)
            ? (data.getNumber(NumberFormat.UInt32LE, 0x80) & 0x3FFFFFFF) : 0
        if (gbClock == 0) gbClock = 4194304
        let nesClock = (vgmVersion >= 0x161 && dataOffset >= 0x88)
            ? (data.getNumber(NumberFormat.UInt32LE, 0x84) & 0x3FFFFFFF) : 0
        if (nesClock == 0) nesClock = 1789773
        let relLoopOffset = data.getNumber(NumberFormat.UInt32LE, 0x1C)
        let loopByteOffset = relLoopOffset > 0 ? (0x1C + relLoopOffset) : dataOffset
        // 2A. SN76489 / T6W28 State (Buffers avoid array literal issues and save RAM)
        let snTone = pins.createBuffer(16) // 8 x UInt16LE
        let snVol = pins.createBuffer(8)
        snVol.fill(15)
        let snLatchedChan = pins.createBuffer(2)
        let snLatchedIsVol = pins.createBuffer(2)
        // 2B. NES 2A03 State
        let nesRegs = pins.createBuffer(0x18)
        let nesLen = pins.createBuffer(4)
        let nesEnvVol = pins.createBuffer(4)
        let nesEnvDiv = pins.createBuffer(4)
        let nesEnvStart = pins.createBuffer(4)
        let nesTriLin = 0
        let nesTriReload = false
        let nesFrameSampleAcc = 0
        // 2C. Game Boy DMG State
        let gbRegs = pins.createBuffer(0x30)
        let gbActive = pins.createBuffer(4)
        let gbLen = pins.createBuffer(8) // 4 x UInt16LE
        let gbEnvVol = pins.createBuffer(4)
        let gbEnvTimer = pins.createBuffer(4)
        let gbWaveShape = 1
        let gbFrameSampleAcc = 0
        let gbTick = 0
        // 2D. Sega Genesis YM2612 State
        let ymRegs0 = pins.createBuffer(0x100)
        let ymRegs1 = pins.createBuffer(0x100)
        let ymFnum = pins.createBuffer(12) // 6 x UInt16LE
        let ymBlock = pins.createBuffer(6)
        let ymKeyOn = pins.createBuffer(6)
        let ymEnvLevel = pins.createBuffer(6)
        ymEnvLevel.fill(127)
        let ymEnvPhase = pins.createBuffer(6)
        let ymDacEnabled = false
        let ymDacTriggerMs = 0
        let ymEnvAcc = 0
        // Track storage
        let introTracks: Instruction[][] = []
        let loopTracks: Instruction[][] = []
        for (let i = 0; i < NUM_CHANNELS; i++) {
            introTracks.push([])
            loopTracks.push([])
        }
        let inLoopSection = (loopByteOffset <= dataOffset)
        let introMs = 0
        let loopMs = 0
        let sampleRemainder = 0
        // --- Chip Register Writers ---
        function writeSnByte(port: number, val: number) {
            let base = port * 4
            if (val & 0x80) {
                let ch = (val >> 5) & 0x03
                snLatchedChan[port] = ch
                let isVol = ((val & 0x10) != 0) ? 1 : 0
                snLatchedIsVol[port] = isVol
                if (isVol) {
                    snVol[base + ch] = val & 0x0F
                } else if (ch == 3) {
                    snTone.setNumber(NumberFormat.UInt16LE, (base + 3) * 2, val & 0x07)
                } else {
                    let cur = snTone.getNumber(NumberFormat.UInt16LE, (base + ch) * 2)
                    snTone.setNumber(NumberFormat.UInt16LE, (base + ch) * 2, (cur & 0x3F0) | (val & 0x0F))
                }
            } else {
                let ch = snLatchedChan[port]
                if (snLatchedIsVol[port]) {
                    snVol[base + ch] = val & 0x0F
                } else if (ch == 3) {
                    snTone.setNumber(NumberFormat.UInt16LE, (base + 3) * 2, val & 0x07)
                } else {
                    let cur = snTone.getNumber(NumberFormat.UInt16LE, (base + ch) * 2)
                    snTone.setNumber(NumberFormat.UInt16LE, (base + ch) * 2, (cur & 0x0F) | ((val & 0x3F) << 4))
                }
            }
        }
        function writeNesReg(reg: number, val: number) {
            if (reg >= 0x18) return
            nesRegs[reg] = val
            if (reg == 0x03) {
                if (nesRegs[0x15] & 0x01) nesLen[0] = LENGTH_BUF[(val >> 3) & 0x1F]
                nesEnvStart[0] = 1
            } else if (reg == 0x07) {
                if (nesRegs[0x15] & 0x02) nesLen[1] = LENGTH_BUF[(val >> 3) & 0x1F]
                nesEnvStart[1] = 1
            } else if (reg == 0x0B) {
                if (nesRegs[0x15] & 0x04) nesLen[2] = LENGTH_BUF[(val >> 3) & 0x1F]
                nesTriReload = true
            } else if (reg == 0x0F) {
                if (nesRegs[0x15] & 0x08) nesLen[3] = LENGTH_BUF[(val >> 3) & 0x1F]
                nesEnvStart[3] = 1
            } else if (reg == 0x15) {
                if (!(val & 0x01)) nesLen[0] = 0
                if (!(val & 0x02)) nesLen[1] = 0
                if (!(val & 0x04)) nesLen[2] = 0
                if (!(val & 0x08)) nesLen[3] = 0
            }
        }
        function writeGbReg(reg: number, val: number) {
            if (reg >= 0x30) return
            gbRegs[reg] = val
            if (reg == 0x01) {
                gbLen.setNumber(NumberFormat.UInt16LE, 0, 64 - (val & 0x3F))
            } else if (reg == 0x02) {
                if ((val & 0xF8) == 0) gbActive[0] = 0
            } else if (reg == 0x04 && (val & 0x80)) {
                if ((gbRegs[0x02] & 0xF8) != 0) {
                    gbActive[0] = 1
                    if (gbLen.getNumber(NumberFormat.UInt16LE, 0) == 0) gbLen.setNumber(NumberFormat.UInt16LE, 0, 64)
                    gbEnvVol[0] = (gbRegs[0x02] >> 4) & 0x0F
                    gbEnvTimer[0] = gbRegs[0x02] & 0x07
                }
            } else if (reg == 0x06) {
                gbLen.setNumber(NumberFormat.UInt16LE, 2, 64 - (val & 0x3F))
            } else if (reg == 0x07) {
                if ((val & 0xF8) == 0) gbActive[1] = 0
            } else if (reg == 0x09 && (val & 0x80)) {
                if ((gbRegs[0x07] & 0xF8) != 0) {
                    gbActive[1] = 1
                    if (gbLen.getNumber(NumberFormat.UInt16LE, 2) == 0) gbLen.setNumber(NumberFormat.UInt16LE, 2, 64)
                    gbEnvVol[1] = (gbRegs[0x07] >> 4) & 0x0F
                    gbEnvTimer[1] = gbRegs[0x07] & 0x07
                }
            } else if (reg == 0x0A) {
                if (!(val & 0x80)) gbActive[2] = 0
            } else if (reg == 0x0B) {
                gbLen.setNumber(NumberFormat.UInt16LE, 4, 256 - val)
            } else if (reg == 0x0E && (val & 0x80)) {
                if (gbRegs[0x0A] & 0x80) {
                    gbActive[2] = 1
                    if (gbLen.getNumber(NumberFormat.UInt16LE, 4) == 0) gbLen.setNumber(NumberFormat.UInt16LE, 4, 256)
                }
            } else if (reg == 0x10) {
                gbLen.setNumber(NumberFormat.UInt16LE, 6, 64 - (val & 0x3F))
            } else if (reg == 0x11) {
                if ((val & 0xF8) == 0) gbActive[3] = 0
            } else if (reg == 0x13 && (val & 0x80)) {
                if ((gbRegs[0x11] & 0xF8) != 0) {
                    gbActive[3] = 1
                    if (gbLen.getNumber(NumberFormat.UInt16LE, 6) == 0) gbLen.setNumber(NumberFormat.UInt16LE, 6, 64)
                    gbEnvVol[3] = (gbRegs[0x11] >> 4) & 0x0F
                    gbEnvTimer[3] = gbRegs[0x11] & 0x07
                }
            } else if (reg >= 0x20 && reg <= 0x2F) {
                let minS = 15
                let maxS = 0
                let jumps = 0
                let prev = (gbRegs[0x20] >> 4) & 0x0F
                for (let i = 0x20; i <= 0x2F; i++) {
                    let s1 = (gbRegs[i] >> 4) & 0x0F
                    let s2 = gbRegs[i] & 0x0F
                    if (s1 < minS) minS = s1
                    if (s1 > maxS) maxS = s1
                    if (s2 < minS) minS = s2
                    if (s2 > maxS) maxS = s2
                    if (Math.abs(s1 - prev) >= 8) jumps++
                    if (Math.abs(s2 - s1) >= 8) jumps++
                    prev = s2
                }
                if (jumps >= 2) gbWaveShape = 15
                else if (jumps == 1 && (maxS - minS) >= 8) gbWaveShape = 2
                else gbWaveShape = 1
            }
        }
        function writeYmReg(port: number, reg: number, val: number) {
            let ymBuf = port == 0 ? ymRegs0 : ymRegs1
            ymBuf[reg] = val
            if (port == 0) {
                if (reg == 0x2B) {
                    ymDacEnabled = (val & 0x80) != 0
                } else if (reg == 0x28) {
                    let chIdx = val & 0x07
                    if (chIdx == 3 || chIdx > 6) return
                    let ch = (chIdx >= 4) ? (chIdx - 1) : chIdx
                    let opMask = (val >> 4) & 0x0F
                    let pBuf = ch >= 3 ? ymRegs1 : ymRegs0
                    let c = ch % 3
                    let alg = pBuf[0xB0 + c] & 0x07
                    let carriers = YM_CARRIER_BUF[alg]
                    if ((opMask & carriers) != 0) {
                        if (!ymKeyOn[ch]) {
                            ymKeyOn[ch] = 1
                            ymEnvPhase[ch] = 1
                        }
                    } else {
                        if (ymKeyOn[ch]) {
                            ymKeyOn[ch] = 0
                            ymEnvPhase[ch] = 4
                        }
                    }
                }
            }
            if (reg >= 0xA0 && reg <= 0xA2) {
                let c = reg - 0xA0
                let ch = port * 3 + c
                let hi = ymBuf[0xA4 + c]
                ymFnum.setNumber(NumberFormat.UInt16LE, ch * 2, ((hi & 0x07) << 8) | val)
                ymBlock[ch] = (hi >> 3) & 0x07
            }
        }
        // --- Hardware Envelope & Frame Sequencers ---
        function clockHardwareFrames(samples: number) {
            nesFrameSampleAcc += samples
            while (nesFrameSampleAcc >= 184) {
                nesFrameSampleAcc -= 184
                for (let ch = 0; ch < 4; ch++) {
                    if (ch == 2) continue
                    let ctrl = nesRegs[ch * 4]
                    let period = ctrl & 0x0F
                    let loopEnv = (ctrl & 0x20) != 0
                    if (nesEnvStart[ch]) {
                        nesEnvStart[ch] = 0
                        nesEnvVol[ch] = 15
                        nesEnvDiv[ch] = period
                    } else if (nesEnvDiv[ch] > 0) {
                        nesEnvDiv[ch]--
                    } else {
                        nesEnvDiv[ch] = period
                        if (nesEnvVol[ch] > 0) nesEnvVol[ch]--
                        else if (loopEnv) nesEnvVol[ch] = 15
                    }
                }
                let triCtrl = nesRegs[0x08]
                if (nesTriReload) {
                    nesTriLin = triCtrl & 0x7F
                } else if (nesTriLin > 0) {
                    nesTriLin--
                }
                if (!(triCtrl & 0x80)) nesTriReload = false
                if (nesFrameSampleAcc < 92) {
                    for (let ch = 0; ch < 4; ch++) {
                        let haltBit = (ch == 2) ? 0x80 : 0x20
                        let halt = (nesRegs[ch * 4] & haltBit) != 0
                        if (!halt && nesLen[ch] > 0) nesLen[ch]--
                    }
                }
            }
            gbFrameSampleAcc += samples
            while (gbFrameSampleAcc >= 86) {
                gbFrameSampleAcc -= 86
                gbTick = (gbTick + 1) & 0x07
                if ((gbTick & 0x01) == 0) {
                    for (let ch = 0; ch < 4; ch++) {
                        let lenReg = ch == 0 ? 0x04 : (ch == 1 ? 0x09 : (ch == 2 ? 0x0E : 0x13))
                        let curLen = gbLen.getNumber(NumberFormat.UInt16LE, ch * 2)
                        if ((gbRegs[lenReg] & 0x40) && curLen > 0) {
                            curLen--
                            gbLen.setNumber(NumberFormat.UInt16LE, ch * 2, curLen)
                            if (curLen == 0) gbActive[ch] = 0
                        }
                    }
                }
                if (gbTick == 7) {
                    for (let ch = 0; ch < 4; ch++) {
                        if (ch == 2 || !gbActive[ch]) continue
                        let envReg = ch == 0 ? 0x02 : (ch == 1 ? 0x07 : 0x11)
                        let regVal = gbRegs[envReg]
                        let period = regVal & 0x07
                        if (period > 0) {
                            if (gbEnvTimer[ch] > 0) gbEnvTimer[ch]--
                            if (gbEnvTimer[ch] == 0) {
                                gbEnvTimer[ch] = period
                                let add = (regVal & 0x08) != 0
                                if (add && gbEnvVol[ch] < 15) gbEnvVol[ch]++
                                else if (!add && gbEnvVol[ch] > 0) gbEnvVol[ch]--
                            }
                        }
                    }
                }
            }
        }
        function stepYmEnvelopes(ms: number) {
            ymEnvAcc += ms
            if (ymEnvAcc < 4) return
            let ticks = Math.floor(ymEnvAcc / 4)
            ymEnvAcc -= ticks * 4
            if (ymDacTriggerMs > 0) {
                ymDacTriggerMs = Math.max(0, ymDacTriggerMs - ticks * 4)
            }
            for (let ch = 0; ch < 6; ch++) {
                let phase = ymEnvPhase[ch]
                if (phase == 0) continue
                let pBuf = ch >= 3 ? ymRegs1 : ymRegs0
                let c = ch % 3
                let alg = pBuf[0xB0 + c] & 0x07
                let carriers = YM_CARRIER_BUF[alg]
                let bestOp = 3
                let bestTl = 127
                for (let op = 0; op < 4; op++) {
                    if (carriers & (1 << op)) {
                        let tl = pBuf[0x40 + YM_OP_BUF[op] + c] & 0x7F
                        if (tl <= bestTl) {
                            bestTl = tl
                            bestOp = op
                        }
                    }
                }
                let opBase = YM_OP_BUF[bestOp] + c
                let ar = pBuf[0x50 + opBase] & 0x1F
                let d1r = pBuf[0x60 + opBase] & 0x1F
                let d2r = pBuf[0x70 + opBase] & 0x1F
                let sl = ((pBuf[0x80 + opBase] >> 4) & 0x0F) << 3
                let rr = pBuf[0x80 + opBase] & 0x0F
                for (let t = 0; t < ticks; t++) {
                    if (phase == 1) {
                        if (ar == 0) { phase = 0; ymEnvLevel[ch] = 127; break }
                        let step = ar >= 28 ? 64 : Math.max(1, ar >> 1)
                        ymEnvLevel[ch] -= step
                        if (ymEnvLevel[ch] <= 0) {
                            ymEnvLevel[ch] = 0
                            phase = 2
                        }
                    } else if (phase == 2) {
                        if (ymEnvLevel[ch] >= sl) {
                            phase = 3
                        } else if (d1r > 0) {
                            ymEnvLevel[ch] += Math.max(1, d1r >> 3)
                            if (ymEnvLevel[ch] >= sl) {
                                ymEnvLevel[ch] = sl
                                phase = 3
                            }
                        }
                    } else if (phase == 3) {
                        if (d2r > 0) {
                            ymEnvLevel[ch] += Math.max(1, d2r >> 4)
                            if (ymEnvLevel[ch] >= 127) {
                                ymEnvLevel[ch] = 127
                                phase = 0
                                break
                            }
                        }
                    } else if (phase == 4) {
                        let rStep = Math.max(2, rr >> 1)
                        ymEnvLevel[ch] += rStep
                        if (ymEnvLevel[ch] >= 127) {
                            ymEnvLevel[ch] = 127
                            phase = 0
                            break
                        }
                    }
                }
                ymEnvPhase[ch] = phase
            }
        }
        function appendInstruction(targetTracks: Instruction[][], ch: number, wave: number, freq: number, ms: number, vol: number) {
            if (freq > 16000) freq = 16000
            if (freq <= 0 || vol <= 0) {
                freq = 0
                vol = 0
            }
            let list = targetTracks[ch]
            let last = list.length > 0 ? list[list.length - 1] : null
            if (isT6W28 && ch == 6 && last && last.vol > 0 && vol > 0 && (last.freq - freq) > 45 && last.ms < 60) {
                last.vol = 0
                vol = 0
            }
            if (last && last.wave == wave && last.freq == freq && last.vol == vol && (last.ms + ms) <= 60000) {
                last.ms += ms
            } else {
                list.push({ wave: wave, freq: freq, ms: ms, vol: vol })
            }
        }
        function pushWait(samples: number) {
            if (samples <= 0) return
            clockHardwareFrames(samples)
            let totalMsFloat = (samples * 1000) / 44100 + sampleRemainder
            let ms = Math.floor(totalMsFloat)
            sampleRemainder = totalMsFloat - ms
            if (ms <= 0) return
            if (inLoopSection) loopMs += ms
            else introMs += ms
            let targetTracks = inLoopSection ? loopTracks : introTracks
            // 1. SN76489 / T6W28 (Channels 0..7)
            for (let ch = 0; ch < 8; ch++) {
                if (isT6W28 && ch == 3) continue
                if (!isT6W28 && ch >= 4) continue
                let rawVol = ATTEN_BUF.getNumber(NumberFormat.UInt16LE, (snVol[ch] & 0x0F) * 2)
                let vol = Math.floor(rawVol * volumeScale)
                let isNoise = (ch == 3 || ch == 7)
                let wave = 15
                let freq = 0
                if (vol > 0) {
                    if (!isNoise) {
                        let period = snTone.getNumber(NumberFormat.UInt16LE, ch * 2)
                        let noiseCh = (ch < 4) ? 3 : 7
                        let driverCh = (ch < 4) ? 2 : 6
                        let isNoiseDriver = (ch == driverCh && (snTone.getNumber(NumberFormat.UInt16LE, noiseCh * 2) & 0x03) == 3)
                        if (isNoiseDriver || period <= 1) {
                            vol = 0
                        } else {
                            freq = Math.floor(snClock / (32 * period))
                        }
                    } else {
                        let noiseCtrl = snTone.getNumber(NumberFormat.UInt16LE, ch * 2)
                        let isWhite = (noiseCtrl & 0x04) != 0
                        let shiftRate = noiseCtrl & 0x03
                        let driverPeriod = snTone.getNumber(NumberFormat.UInt16LE, (ch - 1) * 2)
                        if (shiftRate == 0) freq = Math.floor(snClock / (32 * 16))
                        else if (shiftRate == 1) freq = Math.floor(snClock / (32 * 32))
                        else if (shiftRate == 2) freq = Math.floor(snClock / (32 * 64))
                        else freq = driverPeriod > 1 ? Math.floor(snClock / (32 * driverPeriod)) : 0
                        if (isWhite) {
                            wave = 5
                            vol = Math.floor(vol * 0.65)
                        } else {
                            wave = 4
                            freq = Math.floor(freq / 16)
                            vol = Math.floor(vol * 0.85)
                        }
                    }
                }
                appendInstruction(targetTracks, ch, wave, freq, ms, vol)
            }
            // 2. NES 2A03 (Channels 8..11)
            for (let nch = 0; nch < 4; nch++) {
                let wave = 15
                let freq = 0
                let vol = 0
                if (nesLen[nch] > 0) {
                    if (nch == 0 || nch == 1) {
                        let base = nch * 4
                        let ctrl = nesRegs[base]
                        let rawV = (ctrl & 0x10) ? (ctrl & 0x0F) : nesEnvVol[nch]
                        let timer = ((nesRegs[base + 3] & 0x07) << 8) | nesRegs[base + 2]
                        if (rawV > 0 && timer >= 8) {
                            wave = DUTY_BUF[(ctrl >> 6) & 0x03]
                            freq = Math.floor(nesClock / (16 * (timer + 1)))
                            vol = Math.floor((rawV / 15) * 1023 * volumeScale)
                        }
                    } else if (nch == 2) {
                        let timer = ((nesRegs[0x0B] & 0x07) << 8) | nesRegs[0x0A]
                        if (nesTriLin > 0 && timer >= 2) {
                            wave = 1
                            freq = Math.floor(nesClock / (32 * (timer + 1)))
                            vol = Math.floor(0.8 * 1023 * volumeScale)
                        }
                    } else if (nch == 3) {
                        let ctrl = nesRegs[0x0C]
                        let rawV = (ctrl & 0x10) ? (ctrl & 0x0F) : nesEnvVol[3]
                        if (rawV > 0) {
                            let modeReg = nesRegs[0x0E]
                            let isMetallic = (modeReg & 0x80) != 0
                            let period = NES_NOISE_BUF.getNumber(NumberFormat.UInt16LE, (modeReg & 0x0F) * 2)
                            wave = isMetallic ? 4 : 5
                            freq = Math.floor(nesClock / period)
                            vol = Math.floor((rawV / 15) * 1023 * volumeScale * 0.65)
                        }
                    }
                }
                appendInstruction(targetTracks, 8 + nch, wave, freq, ms, vol)
            }
            // 3. Game Boy DMG (Channels 12..15)
            for (let gch = 0; gch < 4; gch++) {
                let wave = 15
                let freq = 0
                let vol = 0
                if (gbActive[gch]) {
                    if (gch == 0 || gch == 1) {
                        let dutyReg = (gch == 0) ? gbRegs[0x01] : gbRegs[0x06]
                        let loReg = (gch == 0) ? gbRegs[0x03] : gbRegs[0x08]
                        let hiReg = (gch == 0) ? gbRegs[0x04] : gbRegs[0x09]
                        let fVal = ((hiReg & 0x07) << 8) | loReg
                        let rawV = gbEnvVol[gch]
                        if (rawV > 0 && fVal < 2046) {
                            wave = DUTY_BUF[(dutyReg >> 6) & 0x03]
                            freq = Math.floor(gbClock / (32 * (2048 - fVal)))
                            vol = Math.floor((rawV / 15) * 1023 * volumeScale)
                        }
                    } else if (gch == 2) {
                        let levelCode = (gbRegs[0x0C] >> 5) & 0x03
                        let fVal = ((gbRegs[0x0E] & 0x07) << 8) | gbRegs[0x0D]
                        if (levelCode > 0 && fVal < 2046) {
                            let mult = (levelCode == 1) ? 1.0 : (levelCode == 2 ? 0.5 : 0.25)
                            wave = gbWaveShape
                            freq = Math.floor(gbClock / (64 * (2048 - fVal)))
                            vol = Math.floor(mult * 0.85 * 1023 * volumeScale)
                        }
                    } else if (gch == 3) {
                        let rawV = gbEnvVol[3]
                        if (rawV > 0) {
                            let poly = gbRegs[0x12]
                            let shift = (poly >> 4) & 0x0F
                            let is7Bit = (poly & 0x08) != 0
                            let divCode = poly & 0x07
                            let div = (divCode == 0) ? 8 : (divCode * 16)
                            if (shift < 14) {
                                wave = is7Bit ? 4 : 5
                                freq = Math.floor(gbClock / (div << shift))
                                vol = Math.floor((rawV / 15) * 1023 * volumeScale * 0.65)
                            }
                        }
                    }
                }
                appendInstruction(targetTracks, 12 + gch, wave, freq, ms, vol)
            }
            // 4. Experimental Sega Genesis YM2612 (Channels 16..21)
            stepYmEnvelopes(ms)
            for (let ych = 0; ych < 6; ych++) {
                let wave = 15
                let freq = 0
                let vol = 0
                if (ych == 5 && ymDacEnabled) {
                    if (ymDacTriggerMs > 0) {
                        wave = 5
                        freq = 1800
                        vol = Math.floor(0.55 * 1023 * volumeScale)
                    }
                    appendInstruction(targetTracks, 16 + ych, wave, freq, ms, vol)
                    continue
                }
                let fnum = ymFnum.getNumber(NumberFormat.UInt16LE, ych * 2)
                if (ymEnvPhase[ych] > 0 && fnum > 0) {
                    let pBuf = ych >= 3 ? ymRegs1 : ymRegs0
                    let c = ych % 3
                    let fbAlg = pBuf[0xB0 + c]
                    let fb = (fbAlg >> 3) & 0x07
                    let alg = fbAlg & 0x07
                    let carriers = YM_CARRIER_BUF[alg]
                    let minCarrierTl = 127
                    let minModTl = 127
                    let carrierMul = 1
                    for (let op = 0; op < 4; op++) {
                        let opOff = YM_OP_BUF[op] + c
                        let tl = pBuf[0x40 + opOff] & 0x7F
                        if (carriers & (1 << op)) {
                            if (tl <= minCarrierTl) {
                                minCarrierTl = tl
                                let m = pBuf[0x30 + opOff] & 0x0F
                                carrierMul = (m == 0) ? 0.5 : m
                            }
                        } else {
                            if (tl < minModTl) minModTl = tl
                        }
                    }
                    let totalAtten = minCarrierTl + ymEnvLevel[ych]
                    if (totalAtten < 96) {
                        if (alg == 7 || minModTl > 36) {
                            wave = 1
                        } else if (minModTl > 18 || fb >= 4) {
                            wave = 2
                        } else {
                            wave = 11
                        }
                        let shift = 21 - ymBlock[ych]
                        let baseFreq = (ymClock * fnum) / (144 * (1 << shift))
                        freq = Math.floor(baseFreq * carrierMul)
                        let norm = Math.pow(0.917, totalAtten)
                        vol = Math.floor(norm * 1023 * volumeScale * 0.85)
                    }
                }
                appendInstruction(targetTracks, 16 + ych, wave, freq, ms, vol)
            }
        }
        // 3. Parse VGM Command Stream
        let pos = dataOffset
        while (pos < data.length) {
            if (!inLoopSection && pos >= loopByteOffset) {
                inLoopSection = true
            }
            let cmd = data[pos++]
            if (cmd == 0x50) {
                if (pos < data.length) writeSnByte(0, data[pos++])
            } else if (cmd == 0x30) {
                if (pos < data.length) writeSnByte(1, data[pos++])
            } else if (cmd == 0x52) {
                if (pos + 1 < data.length) {
                    writeYmReg(0, data[pos], data[pos + 1])
                    pos += 2
                }
            } else if (cmd == 0x53) {
                if (pos + 1 < data.length) {
                    writeYmReg(1, data[pos], data[pos + 1])
                    pos += 2
                }
            } else if (cmd >= 0x80 && cmd <= 0x8F) {
                if (ymDacEnabled && ymDacTriggerMs == 0) {
                    ymDacTriggerMs = 28
                }
                pushWait(cmd & 0x0F)
            } else if (cmd == 0xB3) {
                if (pos + 1 < data.length) {
                    writeGbReg(data[pos], data[pos + 1])
                    pos += 2
                }
            } else if (cmd == 0xB4) {
                if (pos + 1 < data.length) {
                    writeNesReg(data[pos], data[pos + 1])
                    pos += 2
                }
            } else if (cmd == 0x4F || cmd == 0x3F) {
                pos += 1
            } else if (cmd == 0x61) {
                let wait = data.getNumber(NumberFormat.UInt16LE, pos)
                pos += 2
                pushWait(wait)
            } else if (cmd == 0x62) {
                pushWait(735)
            } else if (cmd == 0x63) {
                pushWait(882)
            } else if (cmd >= 0x70 && cmd <= 0x7F) {
                pushWait((cmd & 0x0F) + 1)
            } else if (cmd == 0x66) {
                break
            } else if (cmd == 0x67) {
                if (pos + 6 <= data.length) {
                    let blockSize = data.getNumber(NumberFormat.UInt32LE, pos + 2)
                    pos += 6 + blockSize
                } else {
                    break
                }
            } else if (cmd == 0x68) {
                pos += 11
            } else if (cmd >= 0x31 && cmd <= 0x3E) {
                pos += 1
            } else if (cmd >= 0x40 && cmd <= 0x4E) {
                pos += 2
            } else if (cmd >= 0x51 && cmd <= 0x5F) {
                pos += 2
            } else if (cmd >= 0xA0 && cmd <= 0xBF) {
                pos += 2
            } else if (cmd >= 0xC0 && cmd <= 0xDF) {
                pos += 3
            } else if (cmd >= 0xE0 && cmd <= 0xFF) {
                pos += 4
            }
        }
        // 4. Compile only channels that produce sound anywhere in the song
        let activeChannels = pins.createBuffer(NUM_CHANNELS)
        for (let ch = 0; ch < NUM_CHANNELS; ch++) {
            for (let i = 0; i < introTracks[ch].length; i++) {
                if (introTracks[ch][i].vol > 0) { activeChannels[ch] = 1; break }
            }
            if (!activeChannels[ch]) {
                for (let i = 0; i < loopTracks[ch].length; i++) {
                    if (loopTracks[ch][i].vol > 0) { activeChannels[ch] = 1; break }
                }
            }
        }
        let introBuffers = compileTracks(introTracks, activeChannels)
        activeLoopBuffers = compileTracks(loopTracks, activeChannels)
        introTracks = null
        loopTracks = null
        data = null
        loopDurationMs = loopMs
        repeatLoop = loop
        if (introBuffers.length > 0 && introMs > 0) {
            queueBuffers(introBuffers, 0)
            if (activeLoopBuffers.length > 0 && loopDurationMs > 0) {
                queueBuffers(activeLoopBuffers, introMs)
                if (repeatLoop) {
                    isLooping = true
                    nextQueueTimeMs = control.millis() + introMs + Math.max(0, loopDurationMs - 80)
                } else {
                    activeLoopBuffers = null
                }
            }
        } else if (activeLoopBuffers.length > 0 && loopDurationMs > 0) {
            queueBuffers(activeLoopBuffers, 0)
            if (repeatLoop) {
                isLooping = true
                nextQueueTimeMs = control.millis() + Math.max(0, loopDurationMs - 80)
            } else {
                activeLoopBuffers = null
            }
        }
        if (!loopHookRegistered) {
            loopHookRegistered = true
            game.onUpdate(function () {
                if (!isLooping || loopDurationMs <= 0) return
                let now = control.millis()
                if (now >= nextQueueTimeMs) {
                    queueBuffers(activeLoopBuffers, 0)
                    if (repeatLoop) {
                        nextQueueTimeMs += loopDurationMs
                    } else {
                        isLooping = false
                        activeLoopBuffers = null
                    }
                }
            })
        }
    }
}