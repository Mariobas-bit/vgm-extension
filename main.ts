//% color="#8E44AD" icon="\uf001" block="VGM Player"
namespace vgm {
    //% shim=music::queuePlayInstructions
    export function queuePlayInstructions(timeDelta: number, buf: Buffer): void { }

    // SN76489 / T6W28 4-bit attenuation (0 = max, 15 = silent) -> MakeCode volume (0..1023)
    const ATTEN_TABLE = [
        1023, 813, 646, 513, 407, 323, 257, 204,
        162, 129, 102, 81, 64, 51, 41, 0
    ]

    // NES 2A03 NTSC Noise Period Table (in CPU cycles)
    const NES_NOISE_PERIOD = [
        4, 8, 16, 32, 64, 96, 128, 160,
        202, 254, 380, 508, 762, 1016, 2034, 4068
    ]

    // NES & Game Boy Length Counter Lookup Table
    const LENGTH_TABLE = [
        10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
        12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30
    ]

    // Duty cycle mapping (0: 12.5%, 1: 25%, 2: 50%, 3: 75% -> 25% acoustic equivalent)
    const DUTY_WAVE = [11, 12, 15, 12]

    // YM2612 Carrier Operator Bitmasks per Algorithm (0..7)
    const YM_CARRIER_MASK = [0x08, 0x08, 0x08, 0x08, 0x0A, 0x0E, 0x0E, 0x0F]
    // YM2612 Operator Register Offsets (Op1=0x00, Op3=0x04, Op2=0x08, Op4=0x0C)
    const YM_OP_OFF = [0x00, 0x08, 0x04, 0x0C]

    // DEFLATE / GZIP Lookup Tables
    const LEN_BASE = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
        35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258
    ]
    const LEN_EXTRA = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
        3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
    ]
    const DIST_BASE = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
        257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
        8193, 12289, 16385, 24577
    ]
    const DIST_EXTRA = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
        7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
    ]
    const CL_ORDER = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15
    ]

    interface Instruction {
        wave: number
        freq: number
        ms: number
        vol: number
    }

    interface HuffTable {
        counts: number[]
        symbols: number[]
    }

    // Virtual Channel Map (22 Total):
    // 0..3:   SN76489 Port 0 (SMS/GG or T6W28 Left)
    // 4..7:   SN76489 Port 1 (T6W28 Right)
    // 8..11:  NES 2A03 (Pulse 1, Pulse 2, Triangle, Noise)
    // 12..15: Game Boy DMG (Square 1, Square 2, Wave, Noise)
    // 16..21: Sega Genesis YM2612 (FM Channels 1..6)
    const NUM_CHANNELS = 22

    let activeLoopBuffers: Buffer[] = []
    let loopDurationMs = 0
    let nextQueueTimeMs = 0
    let isLooping = false
    let repeatLoop = true
    let loopHookRegistered = false

    // --- Pure-TS GZIP (.vgz) Decompressor (RFC 1951 / 1952) ---

    function buildHuffman(lengths: number[], numSyms: number): HuffTable {
        let counts: number[] = []
        for (let i = 0; i <= 15; i++) counts.push(0)
        for (let i = 0; i < numSyms; i++) {
            let l = lengths[i]
            if (l > 0) counts[l]++
        }
        let offsets: number[] = []
        for (let i = 0; i <= 15; i++) offsets.push(0)
        let total = 0
        for (let i = 1; i <= 15; i++) {
            offsets[i] = total
            total += counts[i]
        }
        let symbols: number[] = []
        for (let i = 0; i < total; i++) symbols.push(0)
        for (let i = 0; i < numSyms; i++) {
            let l = lengths[i]
            if (l > 0) {
                symbols[offsets[l]++] = i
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

        if (flags & 0x04) { // FEXTRA
            if (bytePos + 2 > src.length) return null
            let xlen = src.getNumber(NumberFormat.UInt16LE, bytePos)
            bytePos += 2 + xlen
        }
        if (flags & 0x08) { // FNAME
            while (bytePos < src.length && src[bytePos++] != 0) { }
        }
        if (flags & 0x10) { // FCOMMENT
            while (bytePos < src.length && src[bytePos++] != 0) { }
        }
        if (flags & 0x02) { // FHCRC
            bytePos += 2
        }

        let outSize = src.getNumber(NumberFormat.UInt32LE, src.length - 4)
        if (outSize <= 0 || outSize > 524288) return null // 512KB safety limit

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
                let count = t.counts[len]
                if (code - count < first) {
                    return t.symbols[index + (code - first)]
                }
                index += count
                first = (first + count) << 1
                code <<= 1
            }
            return 0
        }

        // Fixed Huffman Tables (BTYPE == 1)
        let fixedLitLens: number[] = []
        for (let i = 0; i <= 143; i++) fixedLitLens.push(8)
        for (let i = 144; i <= 255; i++) fixedLitLens.push(9)
        for (let i = 256; i <= 279; i++) fixedLitLens.push(7)
        for (let i = 280; i <= 287; i++) fixedLitLens.push(8)
        let fixedLit = buildHuffman(fixedLitLens, 288)

        let fixedDistLens: number[] = []
        for (let i = 0; i < 32; i++) fixedDistLens.push(5)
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

                    let clLens: number[] = []
                    for (let i = 0; i < 19; i++) clLens.push(0)
                    for (let i = 0; i < hclen; i++) {
                        clLens[CL_ORDER[i]] = readBits(3)
                    }
                    let clTable = buildHuffman(clLens, 19)

                    let allLens: number[] = []
                    let totalCodes = hlit + hdist
                    while (allLens.length < totalCodes) {
                        let sym = decodeSym(clTable)
                        if (sym < 16) {
                            allLens.push(sym)
                        } else if (sym == 16) {
                            let rep = readBits(2) + 3
                            let prev = allLens.length > 0 ? allLens[allLens.length - 1] : 0
                            for (let r = 0; r < rep; r++) allLens.push(prev)
                        } else if (sym == 17) {
                            let rep = readBits(3) + 3
                            for (let r = 0; r < rep; r++) allLens.push(0)
                        } else if (sym == 18) {
                            let rep = readBits(7) + 11
                            for (let r = 0; r < rep; r++) allLens.push(0)
                        }
                    }

                    let lLens: number[] = []
                    for (let i = 0; i < hlit; i++) lLens.push(allLens[i])
                    let dLens: number[] = []
                    for (let i = 0; i < hdist; i++) dLens.push(allLens[hlit + i])

                    litTable = buildHuffman(lLens, hlit)
                    distTable = buildHuffman(dLens, hdist)
                }

                while (outPos < outSize) {
                    let sym = decodeSym(litTable)
                    if (sym < 256) {
                        out[outPos++] = sym
                    } else if (sym == 256) {
                        break
                    } else {
                        let lenIdx = sym - 257
                        let length = LEN_BASE[lenIdx] + readBits(LEN_EXTRA[lenIdx])
                        let distIdx = decodeSym(distTable)
                        let dist = DIST_BASE[distIdx] + readBits(DIST_EXTRA[distIdx])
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

    function compileTracks(tracks: Instruction[][], activeChannels: boolean[]): Buffer[] {
        let result: Buffer[] = []
        for (let ch = 0; ch < NUM_CHANNELS; ch++) {
            if (!activeChannels[ch]) continue
            let list = tracks[ch]
            if (list.length == 0) continue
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
        for (let b of bufs) {
            queuePlayInstructions(timeDelta, b)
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
        activeLoopBuffers = []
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
        // 2A. SN76489 / T6W28 State
        let snTone = [0, 0, 0, 0, 0, 0, 0, 0]
        let snVol = [15, 15, 15, 15, 15, 15, 15, 15]
        let snLatchedChan = [0, 0]
        let snLatchedIsVol = [false, false]
        // 2B. NES 2A03 State
        let nesRegs = pins.createBuffer(0x18)
        let nesLen = [0, 0, 0, 0]
        let nesEnvVol = [0, 0, 0, 0]
        let nesEnvDiv = [0, 0, 0, 0]
        let nesEnvStart = [false, false, false, false]
        let nesTriLin = 0
        let nesTriReload = false
        let nesFrameSampleAcc = 0
        // 2C. Game Boy DMG State
        let gbRegs = pins.createBuffer(0x30)
        let gbActive = [false, false, false, false]
        let gbLen = [0, 0, 0, 0]
        let gbEnvVol = [0, 0, 0, 0]
        let gbEnvTimer = [0, 0, 0, 0]
        let gbWaveShape = 1
        let gbFrameSampleAcc = 0
        let gbTick = 0
        // 2D. Sega Genesis YM2612 State (Experimental FM)
        let ymRegs = [pins.createBuffer(0x100), pins.createBuffer(0x100)]
        let ymFnum = [0, 0, 0, 0, 0, 0]
        let ymBlock = [0, 0, 0, 0, 0, 0]
        let ymKeyOn = [false, false, false, false, false, false]
        let ymEnvLevel = [127, 127, 127, 127, 127, 127]
        let ymEnvPhase = [0, 0, 0, 0, 0, 0]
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
                snLatchedIsVol[port] = ((val & 0x10) != 0)
                if (snLatchedIsVol[port]) {
                    snVol[base + ch] = val & 0x0F
                } else if (ch == 3) {
                    snTone[base + 3] = val & 0x07
                } else {
                    snTone[base + ch] = (snTone[base + ch] & 0x3F0) | (val & 0x0F)
                }
            } else {
                let ch = snLatchedChan[port]
                if (snLatchedIsVol[port]) {
                    snVol[base + ch] = val & 0x0F
                } else if (ch == 3) {
                    snTone[base + 3] = val & 0x07
                } else {
                    snTone[base + ch] = (snTone[base + ch] & 0x0F) | ((val & 0x3F) << 4)
                }
            }
        }
        function writeNesReg(reg: number, val: number) {
            if (reg >= 0x18) return
            nesRegs[reg] = val
            if (reg == 0x03) {
                if (nesRegs[0x15] & 0x01) nesLen[0] = LENGTH_TABLE[(val >> 3) & 0x1F]
                nesEnvStart[0] = true
            } else if (reg == 0x07) {
                if (nesRegs[0x15] & 0x02) nesLen[1] = LENGTH_TABLE[(val >> 3) & 0x1F]
                nesEnvStart[1] = true
            } else if (reg == 0x0B) {
                if (nesRegs[0x15] & 0x04) nesLen[2] = LENGTH_TABLE[(val >> 3) & 0x1F]
                nesTriReload = true
            } else if (reg == 0x0F) {
                if (nesRegs[0x15] & 0x08) nesLen[3] = LENGTH_TABLE[(val >> 3) & 0x1F]
                nesEnvStart[3] = true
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
                gbLen[0] = 64 - (val & 0x3F)
            } else if (reg == 0x02) {
                if ((val & 0xF8) == 0) gbActive[0] = false
            } else if (reg == 0x04 && (val & 0x80)) {
                if ((gbRegs[0x02] & 0xF8) != 0) {
                    gbActive[0] = true
                    if (gbLen[0] == 0) gbLen[0] = 64
                    gbEnvVol[0] = (gbRegs[0x02] >> 4) & 0x0F
                    gbEnvTimer[0] = gbRegs[0x02] & 0x07
                }
            } else if (reg == 0x06) {
                gbLen[1] = 64 - (val & 0x3F)
            } else if (reg == 0x07) {
                if ((val & 0xF8) == 0) gbActive[1] = false
            } else if (reg == 0x09 && (val & 0x80)) {
                if ((gbRegs[0x07] & 0xF8) != 0) {
                    gbActive[1] = true
                    if (gbLen[1] == 0) gbLen[1] = 64
                    gbEnvVol[1] = (gbRegs[0x07] >> 4) & 0x0F
                    gbEnvTimer[1] = gbRegs[0x07] & 0x07
                }
            } else if (reg == 0x0A) {
                if (!(val & 0x80)) gbActive[2] = false
            } else if (reg == 0x0B) {
                gbLen[2] = 256 - val
            } else if (reg == 0x0E && (val & 0x80)) {
                if (gbRegs[0x0A] & 0x80) {
                    gbActive[2] = true
                    if (gbLen[2] == 0) gbLen[2] = 256
                }
            } else if (reg == 0x10) {
                gbLen[3] = 64 - (val & 0x3F)
            } else if (reg == 0x11) {
                if ((val & 0xF8) == 0) gbActive[3] = false
            } else if (reg == 0x13 && (val & 0x80)) {
                if ((gbRegs[0x11] & 0xF8) != 0) {
                    gbActive[3] = true
                    if (gbLen[3] == 0) gbLen[3] = 64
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
            ymRegs[port][reg] = val
            if (port == 0) {
                if (reg == 0x2B) {
                    ymDacEnabled = (val & 0x80) != 0
                } else if (reg == 0x28) {
                    let chIdx = val & 0x07
                    if (chIdx == 3 || chIdx > 6) return
                    let ch = (chIdx >= 4) ? (chIdx - 1) : chIdx
                    let opMask = (val >> 4) & 0x0F
                    let p = ch >= 3 ? 1 : 0
                    let c = ch % 3
                    let alg = ymRegs[p][0xB0 + c] & 0x07
                    let carriers = YM_CARRIER_MASK[alg]
                    if ((opMask & carriers) != 0) {
                        if (!ymKeyOn[ch]) {
                            ymKeyOn[ch] = true
                            ymEnvPhase[ch] = 1
                        }
                    } else {
                        if (ymKeyOn[ch]) {
                            ymKeyOn[ch] = false
                            ymEnvPhase[ch] = 4
                        }
                    }
                }
            }
            if (reg >= 0xA0 && reg <= 0xA2) {
                let c = reg - 0xA0
                let ch = port * 3 + c
                let hi = ymRegs[port][0xA4 + c]
                ymFnum[ch] = ((hi & 0x07) << 8) | val
                ymBlock[ch] = (hi >> 3) & 0x07
            }
        }
        // --- Hardware Envelope & Frame Sequencers ---
        function clockHardwareFrames(samples: number) {
            // NES 240Hz Quarter-Frame (~183.75 samples at 44.1kHz)
            nesFrameSampleAcc += samples
            while (nesFrameSampleAcc >= 184) {
                nesFrameSampleAcc -= 184
                for (let ch = 0; ch < 4; ch++) {
                    if (ch == 2) continue
                    let ctrl = nesRegs[ch * 4]
                    let period = ctrl & 0x0F
                    let loopEnv = (ctrl & 0x20) != 0
                    if (nesEnvStart[ch]) {
                        nesEnvStart[ch] = false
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
            // Game Boy 512Hz Frame Sequencer (~86.13 samples at 44.1kHz)
            gbFrameSampleAcc += samples
            while (gbFrameSampleAcc >= 86) {
                gbFrameSampleAcc -= 86
                gbTick = (gbTick + 1) & 0x07
                if ((gbTick & 0x01) == 0) {
                    const lenEnableReg = [0x04, 0x09, 0x0E, 0x13]
                    for (let ch = 0; ch < 4; ch++) {
                        if ((gbRegs[lenEnableReg[ch]] & 0x40) && gbLen[ch] > 0) {
                            gbLen[ch]--
                            if (gbLen[ch] == 0) gbActive[ch] = false
                        }
                    }
                }
                if (gbTick == 7) {
                    const envReg = [0x02, 0x07, 0, 0x11]
                    for (let ch = 0; ch < 4; ch++) {
                        if (ch == 2) continue
                        if (!gbActive[ch]) continue
                        let regVal = gbRegs[envReg[ch]]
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
                let p = ch >= 3 ? 1 : 0
                let c = ch % 3
                let alg = ymRegs[p][0xB0 + c] & 0x07
                let carriers = YM_CARRIER_MASK[alg]
                let bestOp = 3
                let bestTl = 127
                for (let op = 0; op < 4; op++) {
                    if (carriers & (1 << op)) {
                        let tl = ymRegs[p][0x40 + YM_OP_OFF[op] + c] & 0x7F
                        if (tl <= bestTl) {
                            bestTl = tl
                            bestOp = op
                        }
                    }
                }
                let opBase = YM_OP_OFF[bestOp] + c
                let ar = ymRegs[p][0x50 + opBase] & 0x1F
                let d1r = ymRegs[p][0x60 + opBase] & 0x1F
                let d2r = ymRegs[p][0x70 + opBase] & 0x1F
                let sl = ((ymRegs[p][0x80 + opBase] >> 4) & 0x0F) << 3
                let rr = ymRegs[p][0x80 + opBase] & 0x0F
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
                let rawVol = ATTEN_TABLE[snVol[ch] & 0x0F]
                let vol = Math.floor(rawVol * volumeScale)
                let isNoise = (ch == 3 || ch == 7)
                let wave = 15
                let freq = 0
                if (vol > 0) {
                    if (!isNoise) {
                        let period = snTone[ch]
                        let noiseCh = (ch < 4) ? 3 : 7
                        let driverCh = (ch < 4) ? 2 : 6
                        let isNoiseDriver = (ch == driverCh && (snTone[noiseCh] & 0x03) == 3)
                        if (isNoiseDriver || period <= 1) {
                            vol = 0
                        } else {
                            freq = Math.floor(snClock / (32 * period))
                        }
                    } else {
                        let noiseCtrl = snTone[ch]
                        let isWhite = (noiseCtrl & 0x04) != 0
                        let shiftRate = noiseCtrl & 0x03
                        let driverPeriod = snTone[ch - 1]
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
                            wave = DUTY_WAVE[(ctrl >> 6) & 0x03]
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
                            let period = NES_NOISE_PERIOD[modeReg & 0x0F]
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
                            wave = DUTY_WAVE[(dutyReg >> 6) & 0x03]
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
                if (ymEnvPhase[ych] > 0 && ymFnum[ych] > 0) {
                    let p = ych >= 3 ? 1 : 0
                    let c = ych % 3
                    let fbAlg = ymRegs[p][0xB0 + c]
                    let fb = (fbAlg >> 3) & 0x07
                    let alg = fbAlg & 0x07
                    let carriers = YM_CARRIER_MASK[alg]
                    let minCarrierTl = 127
                    let minModTl = 127
                    let carrierMul = 1
                    for (let op = 0; op < 4; op++) {
                        let opOff = YM_OP_OFF[op] + c
                        let tl = ymRegs[p][0x40 + opOff] & 0x7F
                        if (carriers & (1 << op)) {
                            if (tl <= minCarrierTl) {
                                minCarrierTl = tl
                                let m = ymRegs[p][0x30 + opOff] & 0x0F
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
                        let baseFreq = (ymClock * ymFnum[ych]) / (144 * (1 << shift))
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
        let activeChannels: boolean[] = []
        for (let ch = 0; ch < NUM_CHANNELS; ch++) {
            let active = false
            for (let inst of introTracks[ch]) {
                if (inst.vol > 0) { active = true; break }
            }
            if (!active) {
                for (let inst of loopTracks[ch]) {
                    if (inst.vol > 0) { active = true; break }
                }
            }
            activeChannels.push(active)
        }
        let introBuffers = compileTracks(introTracks, activeChannels)
        activeLoopBuffers = compileTracks(loopTracks, activeChannels)
        // Free intermediate arrays & decompressed VGM buffer for hardware RAM safety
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
                    activeLoopBuffers = []
                }
            }
        } else if (activeLoopBuffers.length > 0 && loopDurationMs > 0) {
            queueBuffers(activeLoopBuffers, 0)
            if (repeatLoop) {
                isLooping = true
                nextQueueTimeMs = control.millis() + Math.max(0, loopDurationMs - 80)
            } else {
                activeLoopBuffers = []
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
                        activeLoopBuffers = []
                    }
                }
            })
        }
    }
}