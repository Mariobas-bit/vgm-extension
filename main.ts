namespace music {
    //% shim=music::queuePlayInstructions
    export function queuePlayInstructions(timeDelta: number, buf: Buffer): void { }
}

//% color="#8E44AD" icon="\uf001" block="VGM Player"
namespace vgm {
    let ATTEN_BUF: Buffer = null
    let NES_NOISE_BUF: Buffer = null
    let LENGTH_BUF: Buffer = null
    let DUTY_BUF: Buffer = null
    let YM_CARRIER_BUF: Buffer = null
    let YM_OP_BUF: Buffer = null
    let LEN_BASE_BUF: Buffer = null
    let LEN_EXTRA_BUF: Buffer = null
    let DIST_BASE_BUF: Buffer = null
    let DIST_EXTRA_BUF: Buffer = null
    let CL_ORDER_BUF: Buffer = null

    function ensureTables() {
        if (ATTEN_BUF) return
        ATTEN_BUF = hex`ff032d0386020102970143010101cc00a2008100660051004000330029000000`
        NES_NOISE_BUF = hex`0400080010002000400060008000a000ca00fe007c01fc01fa02f803f207e40f`
        LENGTH_BUF = hex`0afe140228045006a0083c0a0e0c1a0e0c10181230146016c018481a101c201e`
        DUTY_BUF = hex`0b0c0f0c`
        YM_CARRIER_BUF = hex`080808080a0e0e0f`
        YM_OP_BUF = hex`0008040c`
        LEN_BASE_BUF = hex`03000400050006000700080009000a000b000d000f001100130017001b001f0023002b0033003b0043005300630073008300a300c300e3000201`
        LEN_EXTRA_BUF = hex`0000000000000000010101010202020203030303040404040505050500`
        DIST_BASE_BUF = hex`01000200030004000500070009000d001100190021003100410061008100c1000101810101020103010401060108010c01100118012001300140016001`
        DIST_EXTRA_BUF = hex`000000000101020203030404050506060707080809090a0a0b0b0c0c0d0d`
        CL_ORDER_BUF = hex`10111200080709060a050b040c030d020e010f`
    }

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

    interface BitReader {
        src: Buffer
        bytePos: number
        bitBuf: number
        bitCnt: number
    }

    interface VgmState {
        volumeScale: number
        isT6W28: boolean
        hasPort1: boolean
        hasSn: boolean
        hasYm: boolean
        hasGb: boolean
        hasNes: boolean
        snClock: number
        ymClock: number
        gbClock: number
        nesClock: number

        // SN76489 / T6W28
        snTone: Buffer
        snVol: Buffer
        snLatchedChan: Buffer
        snLatchedIsVol: Buffer

        // NES 2A03
        nesRegs: Buffer
        nesLen: Buffer
        nesEnvVol: Buffer
        nesEnvDiv: Buffer
        nesEnvStart: Buffer
        nesTriLin: number
        nesTriReload: boolean
        nesFrameSampleAcc: number

        // Game Boy DMG
        gbRegs: Buffer
        gbActive: Buffer
        gbLen: Buffer
        gbEnvVol: Buffer
        gbEnvTimer: Buffer
        gbWaveShape: number
        gbFrameSampleAcc: number
        gbTick: number

        // Sega Genesis YM2612
        ymRegs0: Buffer
        ymRegs1: Buffer
        ymFnum: Buffer
        ymBlock: Buffer
        ymKeyOn: Buffer
        ymEnvLevel: Buffer
        ymEnvPhase: Buffer
        ymDacEnabled: boolean
        ymDacTriggerMs: number
        ymEnvAcc: number

        // Timeline & Track Buffers
        introTracks: Instruction[][]
        loopTracks: Instruction[][]
        inLoopSection: boolean
        introMs: number
        loopMs: number
        sampleRemainder: number
    }

    const NUM_CHANNELS = 22

    interface PlaybackState {
        activeLoopBuffers: Buffer[]
        loopDurationMs: number
        nextQueueTimeMs: number
        isLooping: boolean
        repeatLoop: boolean
        loopHookRegistered: boolean
    }

    function getPlaybackState(): PlaybackState {
        let d = game.currentScene().data
        if (!d.__vgmState) {
            d.__vgmState = {
                activeLoopBuffers: [],
                loopDurationMs: 0,
                nextQueueTimeMs: 0,
                isLooping: false,
                repeatLoop: true,
                loopHookRegistered: false
            }
        }
        return d.__vgmState
    }

    // --- Top-Level GZIP / DEFLATE Helpers ---

    function readBits(br: BitReader, n: number): number {
        while (br.bitCnt < n) {
            if (br.bytePos >= br.src.length - 8) return 0
            br.bitBuf |= (br.src.getUint8(br.bytePos++) << br.bitCnt)
            br.bitCnt += 8
        }
        let val = br.bitBuf & ((1 << n) - 1)
        br.bitBuf >>>= n
        br.bitCnt -= n
        return val
    }

    function decodeSym(br: BitReader, t: HuffTable): number {
        let code = 0
        let first = 0
        let index = 0
        for (let len = 1; len <= 15; len++) {
            code |= readBits(br, 1)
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

    function buildHuffman(lengths: Buffer, numSyms: number): HuffTable {
        let counts = pins.createBuffer(32)
        for (let i = 0; i < numSyms; i++) {
            let l = lengths.getUint8(i)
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
            let l = lengths.getUint8(i)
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
        ensureTables()
        if (!src || src.length < 18) return src
        if (src.getUint8(0) != 0x1F || src.getUint8(1) != 0x8B || src.getUint8(2) != 8) return src

        let flags = src.getUint8(3)
        let bytePos = 10

        if (flags & 0x04) {
            if (bytePos + 2 > src.length) return null
            let xlen = src.getNumber(NumberFormat.UInt16LE, bytePos)
            bytePos += 2 + xlen
        }
        if (flags & 0x08) {
            while (bytePos < src.length && src.getUint8(bytePos++) != 0) { }
        }
        if (flags & 0x10) {
            while (bytePos < src.length && src.getUint8(bytePos++) != 0) { }
        }
        if (flags & 0x02) {
            bytePos += 2
        }

        let outSize = src.getNumber(NumberFormat.UInt32LE, src.length - 4)
        if (outSize <= 0 || outSize > 524288) return null

        let out = pins.createBuffer(outSize)
        let outPos = 0
        let br: BitReader = { src: src, bytePos: bytePos, bitBuf: 0, bitCnt: 0 }

        let fixedLitLens = pins.createBuffer(288)
        for (let i = 0; i <= 143; i++) fixedLitLens.setUint8(i, 8)
        for (let i = 144; i <= 255; i++) fixedLitLens.setUint8(i, 9)
        for (let i = 256; i <= 279; i++) fixedLitLens.setUint8(i, 7)
        for (let i = 280; i <= 287; i++) fixedLitLens.setUint8(i, 8)
        let fixedLit = buildHuffman(fixedLitLens, 288)

        let fixedDistLens = pins.createBuffer(32)
        fixedDistLens.fill(5)
        let fixedDist = buildHuffman(fixedDistLens, 32)

        let bfinal = 0
        while (!bfinal && outPos < outSize) {
            bfinal = readBits(br, 1)
            let btype = readBits(br, 2)

            if (btype == 0) {
                br.bitBuf = 0
                br.bitCnt = 0
                let len = src.getNumber(NumberFormat.UInt16LE, br.bytePos)
                br.bytePos += 4
                for (let i = 0; i < len && outPos < outSize; i++) {
                    out.setUint8(outPos++, src.getUint8(br.bytePos++))
                }
            } else if (btype == 1 || btype == 2) {
                let litTable = fixedLit
                let distTable = fixedDist

                if (btype == 2) {
                    let hlit = readBits(br, 5) + 257
                    let hdist = readBits(br, 5) + 1
                    let hclen = readBits(br, 4) + 4

                    let clLens = pins.createBuffer(19)
                    for (let i = 0; i < hclen; i++) {
                        clLens.setUint8(CL_ORDER_BUF.getUint8(i), readBits(br, 3))
                    }
                    let clTable = buildHuffman(clLens, 19)

                    let totalCodes = hlit + hdist
                    let allLens = pins.createBuffer(totalCodes)
                    let idx = 0
                    while (idx < totalCodes) {
                        let sym = decodeSym(br, clTable)
                        if (sym < 16) {
                            allLens.setUint8(idx++, sym)
                        } else if (sym == 16) {
                            let rep = readBits(br, 2) + 3
                            let prev = idx > 0 ? allLens.getUint8(idx - 1) : 0
                            for (let r = 0; r < rep && idx < totalCodes; r++) allLens.setUint8(idx++, prev)
                        } else if (sym == 17) {
                            let rep = readBits(br, 3) + 3
                            for (let r = 0; r < rep && idx < totalCodes; r++) allLens.setUint8(idx++, 0)
                        } else if (sym == 18) {
                            let rep = readBits(br, 7) + 11
                            for (let r = 0; r < rep && idx < totalCodes; r++) allLens.setUint8(idx++, 0)
                        }
                    }

                    litTable = buildHuffman(allLens.slice(0, hlit), hlit)
                    distTable = buildHuffman(allLens.slice(hlit, hdist), hdist)
                }

                while (outPos < outSize) {
                    let sym = decodeSym(br, litTable)
                    if (sym < 256) {
                        out.setUint8(outPos++, sym)
                    } else if (sym == 256) {
                        break
                    } else {
                        let lenIdx = sym - 257
                        let length = LEN_BASE_BUF.getNumber(NumberFormat.UInt16LE, lenIdx * 2) + readBits(br, LEN_EXTRA_BUF.getUint8(lenIdx))
                        let distIdx = decodeSym(br, distTable)
                        let dist = DIST_BASE_BUF.getNumber(NumberFormat.UInt16LE, distIdx * 2) + readBits(br, DIST_EXTRA_BUF.getUint8(distIdx))
                        for (let i = 0; i < length && outPos < outSize; i++) {
                            out.setUint8(outPos, out.getUint8(outPos - dist))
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
    // --- Top-Level Chip Register Writers & Evaluators ---
    function writeSnByte(st: VgmState, port: number, val: number) {
        st.hasSn = true
        if (port == 1) st.hasPort1 = true
        let base = port * 4
        if (val & 0x80) {
            let ch = (val >> 5) & 0x03
            st.snLatchedChan.setUint8(port, ch)
            let isVol = ((val & 0x10) != 0) ? 1 : 0
            st.snLatchedIsVol.setUint8(port, isVol)
            if (isVol) {
                st.snVol.setUint8(base + ch, val & 0x0F)
            } else if (ch == 3) {
                st.snTone.setNumber(NumberFormat.UInt16LE, (base + 3) * 2, val & 0x07)
            } else {
                let cur = st.snTone.getNumber(NumberFormat.UInt16LE, (base + ch) * 2)
                st.snTone.setNumber(NumberFormat.UInt16LE, (base + ch) * 2, (cur & 0x3F0) | (val & 0x0F))
            }
        } else {
            let ch = st.snLatchedChan.getUint8(port)
            if (st.snLatchedIsVol.getUint8(port)) {
                st.snVol.setUint8(base + ch, val & 0x0F)
            } else if (ch == 3) {
                st.snTone.setNumber(NumberFormat.UInt16LE, (base + 3) * 2, val & 0x07)
            } else {
                let cur = st.snTone.getNumber(NumberFormat.UInt16LE, (base + ch) * 2)
                st.snTone.setNumber(NumberFormat.UInt16LE, (base + ch) * 2, (cur & 0x0F) | ((val & 0x3F) << 4))
            }
        }
    }
    function writeNesReg(st: VgmState, reg: number, val: number) {
        st.hasNes = true
        if (reg >= 0x18) return
        st.nesRegs.setUint8(reg, val)
        let status = st.nesRegs.getUint8(0x15)
        if (reg == 0x03) {
            if (status & 0x01) st.nesLen.setUint8(0, LENGTH_BUF.getUint8((val >> 3) & 0x1F))
            st.nesEnvStart.setUint8(0, 1)
        } else if (reg == 0x07) {
            if (status & 0x02) st.nesLen.setUint8(1, LENGTH_BUF.getUint8((val >> 3) & 0x1F))
            st.nesEnvStart.setUint8(1, 1)
        } else if (reg == 0x0B) {
            if (status & 0x04) st.nesLen.setUint8(2, LENGTH_BUF.getUint8((val >> 3) & 0x1F))
            st.nesTriReload = true
        } else if (reg == 0x0F) {
            if (status & 0x08) st.nesLen.setUint8(3, LENGTH_BUF.getUint8((val >> 3) & 0x1F))
            st.nesEnvStart.setUint8(3, 1)
        } else if (reg == 0x15) {
            if (!(val & 0x01)) st.nesLen.setUint8(0, 0)
            if (!(val & 0x02)) st.nesLen.setUint8(1, 0)
            if (!(val & 0x04)) st.nesLen.setUint8(2, 0)
            if (!(val & 0x08)) st.nesLen.setUint8(3, 0)
        }
    }
    function writeGbReg(st: VgmState, reg: number, val: number) {
        st.hasGb = true
        if (reg >= 0x30) return
        st.gbRegs.setUint8(reg, val)
        if (reg == 0x01) {
            st.gbLen.setNumber(NumberFormat.UInt16LE, 0, 64 - (val & 0x3F))
        } else if (reg == 0x02) {
            if ((val & 0xF8) == 0) st.gbActive.setUint8(0, 0)
        } else if (reg == 0x04 && (val & 0x80)) {
            let nr12 = st.gbRegs.getUint8(0x02)
            if ((nr12 & 0xF8) != 0) {
                st.gbActive.setUint8(0, 1)
                if (st.gbLen.getNumber(NumberFormat.UInt16LE, 0) == 0) st.gbLen.setNumber(NumberFormat.UInt16LE, 0, 64)
                st.gbEnvVol.setUint8(0, (nr12 >> 4) & 0x0F)
                st.gbEnvTimer.setUint8(0, nr12 & 0x07)
            }
        } else if (reg == 0x06) {
            st.gbLen.setNumber(NumberFormat.UInt16LE, 2, 64 - (val & 0x3F))
        } else if (reg == 0x07) {
            if ((val & 0xF8) == 0) st.gbActive.setUint8(1, 0)
        } else if (reg == 0x09 && (val & 0x80)) {
            let nr22 = st.gbRegs.getUint8(0x07)
            if ((nr22 & 0xF8) != 0) {
                st.gbActive.setUint8(1, 1)
                if (st.gbLen.getNumber(NumberFormat.UInt16LE, 2) == 0) st.gbLen.setNumber(NumberFormat.UInt16LE, 2, 64)
                st.gbEnvVol.setUint8(1, (nr22 >> 4) & 0x0F)
                st.gbEnvTimer.setUint8(1, nr22 & 0x07)
            }
        } else if (reg == 0x0A) {
            if (!(val & 0x80)) st.gbActive.setUint8(2, 0)
        } else if (reg == 0x0B) {
            st.gbLen.setNumber(NumberFormat.UInt16LE, 4, 256 - val)
        } else if (reg == 0x0E && (val & 0x80)) {
            if (st.gbRegs.getUint8(0x0A) & 0x80) {
                st.gbActive.setUint8(2, 1)
                if (st.gbLen.getNumber(NumberFormat.UInt16LE, 4) == 0) st.gbLen.setNumber(NumberFormat.UInt16LE, 4, 256)
            }
        } else if (reg == 0x10) {
            st.gbLen.setNumber(NumberFormat.UInt16LE, 6, 64 - (val & 0x3F))
        } else if (reg == 0x11) {
            if ((val & 0xF8) == 0) st.gbActive.setUint8(3, 0)
        } else if (reg == 0x13 && (val & 0x80)) {
            let nr42 = st.gbRegs.getUint8(0x11)
            if ((nr42 & 0xF8) != 0) {
                st.gbActive.setUint8(3, 1)
                if (st.gbLen.getNumber(NumberFormat.UInt16LE, 6) == 0) st.gbLen.setNumber(NumberFormat.UInt16LE, 6, 64)
                st.gbEnvVol.setUint8(3, (nr42 >> 4) & 0x0F)
                st.gbEnvTimer.setUint8(3, nr42 & 0x07)
            }
        } else if (reg >= 0x20 && reg <= 0x2F) {
            let minS = 15
            let maxS = 0
            let jumps = 0
            let prev = (st.gbRegs.getUint8(0x20) >> 4) & 0x0F
            for (let i = 0x20; i <= 0x2F; i++) {
                let b = st.gbRegs.getUint8(i)
                let s1 = (b >> 4) & 0x0F
                let s2 = b & 0x0F
                if (s1 < minS) minS = s1
                if (s1 > maxS) maxS = s1
                if (s2 < minS) minS = s2
                if (s2 > maxS) maxS = s2
                if (Math.abs(s1 - prev) >= 8) jumps++
                if (Math.abs(s2 - s1) >= 8) jumps++
                prev = s2
            }
            if (jumps >= 2) st.gbWaveShape = 15
            else if (jumps == 1 && (maxS - minS) >= 8) st.gbWaveShape = 2
            else st.gbWaveShape = 1
        }
    }
    function writeYmReg(st: VgmState, port: number, reg: number, val: number) {
        st.hasYm = true
        let ymBuf = port == 0 ? st.ymRegs0 : st.ymRegs1
        ymBuf.setUint8(reg, val)

        if (port == 0) {
            if (reg == 0x2B) {
                st.ymDacEnabled = (val & 0x80) != 0
            } else if (reg == 0x28) {
                let chIdx = val & 0x07
                if (chIdx == 3 || chIdx > 6) return
                let ch = (chIdx >= 4) ? (chIdx - 1) : chIdx
                let opMask = (val >> 4) & 0x0F
                let pBuf = ch >= 3 ? st.ymRegs1 : st.ymRegs0
                let c = ch % 3
                let alg = pBuf.getUint8(0xB0 + c) & 0x07
                let carriers = YM_CARRIER_BUF.getUint8(alg)

                if ((opMask & carriers) != 0) {
                    st.ymKeyOn.setUint8(ch, 1)
                    st.ymEnvPhase.setUint8(ch, 1)
                    // Instant attack for fast-attack patches (AR >= 26)
                    for (let op = 0; op < 4; op++) {
                        if (carriers & (1 << op)) {
                            let ar = pBuf.getUint8(0x50 + YM_OP_BUF.getUint8(op) + c) & 0x1F
                            if (ar >= 26) {
                                st.ymEnvLevel.setUint8(ch, 0)
                                st.ymEnvPhase.setUint8(ch, 2)
                                break
                            }
                        }
                    }
                } else {
                    if (st.ymKeyOn.getUint8(ch)) {
                        st.ymKeyOn.setUint8(ch, 0)
                        st.ymEnvPhase.setUint8(ch, 4)
                    }
                }
            }
        }

        if (reg >= 0xA0 && reg <= 0xA2) {
            let c = reg - 0xA0
            let ch = port * 3 + c
            let hi = ymBuf.getUint8(0xA4 + c)
            st.ymFnum.setNumber(NumberFormat.UInt16LE, ch * 2, ((hi & 0x07) << 8) | val)
            st.ymBlock.setUint8(ch, (hi >> 3) & 0x07)
        }
    }
    function clockHardwareFrames(st: VgmState, samples: number) {
        if (st.hasNes) {
            st.nesFrameSampleAcc += samples
            while (st.nesFrameSampleAcc >= 184) {
                st.nesFrameSampleAcc -= 184
                for (let ch = 0; ch < 4; ch++) {
                    if (ch == 2) continue
                    let ctrl = st.nesRegs.getUint8(ch * 4)
                    let period = ctrl & 0x0F
                    let loopEnv = (ctrl & 0x20) != 0
                    if (st.nesEnvStart.getUint8(ch)) {
                        st.nesEnvStart.setUint8(ch, 0)
                        st.nesEnvVol.setUint8(ch, 15)
                        st.nesEnvDiv.setUint8(ch, period)
                    } else if (st.nesEnvDiv.getUint8(ch) > 0) {
                        st.nesEnvDiv.setUint8(ch, st.nesEnvDiv.getUint8(ch) - 1)
                    } else {
                        st.nesEnvDiv.setUint8(ch, period)
                        let curV = st.nesEnvVol.getUint8(ch)
                        if (curV > 0) st.nesEnvVol.setUint8(ch, curV - 1)
                        else if (loopEnv) st.nesEnvVol.setUint8(ch, 15)
                    }
                }
                let triCtrl = st.nesRegs.getUint8(0x08)
                if (st.nesTriReload) {
                    st.nesTriLin = triCtrl & 0x7F
                } else if (st.nesTriLin > 0) {
                    st.nesTriLin--
                }
                if (!(triCtrl & 0x80)) st.nesTriReload = false
                if (st.nesFrameSampleAcc < 92) {
                    for (let ch = 0; ch < 4; ch++) {
                        let haltBit = (ch == 2) ? 0x80 : 0x20
                        let halt = (st.nesRegs.getUint8(ch * 4) & haltBit) != 0
                        let curLen = st.nesLen.getUint8(ch)
                        if (!halt && curLen > 0) st.nesLen.setUint8(ch, curLen - 1)
                    }
                }
            }
        }
        if (st.hasGb) {
            st.gbFrameSampleAcc += samples
            while (st.gbFrameSampleAcc >= 86) {
                st.gbFrameSampleAcc -= 86
                st.gbTick = (st.gbTick + 1) & 0x07
                if ((st.gbTick & 0x01) == 0) {
                    for (let ch = 0; ch < 4; ch++) {
                        let lenReg = ch == 0 ? 0x04 : (ch == 1 ? 0x09 : (ch == 2 ? 0x0E : 0x13))
                        let curLen = st.gbLen.getNumber(NumberFormat.UInt16LE, ch * 2)
                        if ((st.gbRegs.getUint8(lenReg) & 0x40) && curLen > 0) {
                            curLen--
                            st.gbLen.setNumber(NumberFormat.UInt16LE, ch * 2, curLen)
                            if (curLen == 0) st.gbActive.setUint8(ch, 0)
                        }
                    }
                }
                if (st.gbTick == 7) {
                    for (let ch = 0; ch < 4; ch++) {
                        if (ch == 2 || !st.gbActive.getUint8(ch)) continue
                        let envReg = ch == 0 ? 0x02 : (ch == 1 ? 0x07 : 0x11)
                        let regVal = st.gbRegs.getUint8(envReg)
                        let period = regVal & 0x07
                        if (period > 0) {
                            let tmr = st.gbEnvTimer.getUint8(ch)
                            if (tmr > 0) {
                                tmr--
                                st.gbEnvTimer.setUint8(ch, tmr)
                            }
                            if (tmr == 0) {
                                st.gbEnvTimer.setUint8(ch, period)
                                let add = (regVal & 0x08) != 0
                                let v = st.gbEnvVol.getUint8(ch)
                                if (add && v < 15) st.gbEnvVol.setUint8(ch, v + 1)
                                else if (!add && v > 0) st.gbEnvVol.setUint8(ch, v - 1)
                            }
                        }
                    }
                }
            }
        }
    }
    function stepYmEnvelopes(st: VgmState, ms: number) {
        st.ymEnvAcc += ms
        if (st.ymEnvAcc < 4) return
        let ticks = Math.floor(st.ymEnvAcc / 4)
        st.ymEnvAcc -= ticks * 4
        if (st.ymDacTriggerMs > 0) {
            st.ymDacTriggerMs = Math.max(0, st.ymDacTriggerMs - ticks * 4)
        }
        for (let ch = 0; ch < 6; ch++) {
            let phase = st.ymEnvPhase.getUint8(ch)
            if (phase == 0) continue
            let pBuf = ch >= 3 ? st.ymRegs1 : st.ymRegs0
            let c = ch % 3
            let alg = pBuf.getUint8(0xB0 + c) & 0x07
            let carriers = YM_CARRIER_BUF.getUint8(alg)
            let bestOp = 3
            let bestTl = 127
            for (let op = 0; op < 4; op++) {
                if (carriers & (1 << op)) {
                    let tl = pBuf.getUint8(0x40 + YM_OP_BUF.getUint8(op) + c) & 0x7F
                    if (tl <= bestTl) {
                        bestTl = tl
                        bestOp = op
                    }
                }
            }
            let opBase = YM_OP_BUF.getUint8(bestOp) + c
            let ar = pBuf.getUint8(0x50 + opBase) & 0x1F
            let d1r = pBuf.getUint8(0x60 + opBase) & 0x1F
            let d2r = pBuf.getUint8(0x70 + opBase) & 0x1F
            let sl = ((pBuf.getUint8(0x80 + opBase) >> 4) & 0x0F) << 3
            let rr = pBuf.getUint8(0x80 + opBase) & 0x0F
            let lvl = st.ymEnvLevel.getUint8(ch)
            for (let t = 0; t < ticks; t++) {
                if (phase == 1) {
                    if (ar == 0) { phase = 0; lvl = 127; break }
                    let step = ar >= 28 ? 64 : Math.max(1, ar >> 1)
                    lvl -= step
                    if (lvl <= 0) {
                        lvl = 0
                        phase = 2
                    }
                } else if (phase == 2) {
                    if (lvl >= sl) {
                        phase = 3
                    } else if (d1r > 0) {
                        lvl += Math.max(1, d1r >> 3)
                        if (lvl >= sl) {
                            lvl = sl
                            phase = 3
                        }
                    }
                } else if (phase == 3) {
                    if (d2r > 0) {
                        lvl += Math.max(1, d2r >> 4)
                        if (lvl >= 127) {
                            lvl = 127
                            phase = 0
                            break
                        }
                    }
                } else if (phase == 4) {
                    let rStep = Math.max(2, rr >> 1)
                    lvl += rStep
                    if (lvl >= 127) {
                        lvl = 127
                        phase = 0
                        break
                    }
                }
            }
            st.ymEnvLevel.setUint8(ch, lvl)
            st.ymEnvPhase.setUint8(ch, phase)
        }
    }
    function appendInstruction(st: VgmState, targetTracks: Instruction[][], ch: number, wave: number, freq: number, ms: number, vol: number) {
        if (freq > 16000) freq = 16000
        if (freq <= 0 || vol <= 0) {
            freq = 0
            vol = 0
        }
        let list = targetTracks[ch]
        let last = list.length > 0 ? list[list.length - 1] : null
        if ((st.isT6W28 || st.hasPort1) && ch == 6 && last && last.vol > 0 && vol > 0 && (last.freq - freq) > 45 && last.ms < 60) {
            last.vol = 0
            vol = 0
        }
        if (last && last.wave == wave && last.freq == freq && last.vol == vol && (last.ms + ms) <= 60000) {
            last.ms += ms
        } else {
            list.push({ wave: wave, freq: freq, ms: ms, vol: vol })
        }
    }
    function pushWait(st: VgmState, samples: number) {
        if (samples <= 0) return
        clockHardwareFrames(st, samples)
        let totalMsFloat = (samples * 1000) / 44100 + st.sampleRemainder
        let ms = Math.floor(totalMsFloat)
        st.sampleRemainder = totalMsFloat - ms
        if (ms <= 0) return
        if (st.inLoopSection) st.loopMs += ms
        else st.introMs += ms
        let targetTracks = st.inLoopSection ? st.loopTracks : st.introTracks
        // 1. SN76489 / T6W28 (Channels 0..7)
        if (st.hasSn) {
            for (let ch = 0; ch < 8; ch++) {
                if ((st.isT6W28 || st.hasPort1) && ch == 3) continue
                let rawVol = ATTEN_BUF.getNumber(NumberFormat.UInt16LE, (st.snVol.getUint8(ch) & 0x0F) * 2)
                let vol = Math.floor(rawVol * st.volumeScale)
                let isNoise = (ch == 3 || ch == 7)
                let wave = 15
                let freq = 0
                if (vol > 0) {
                    if (!isNoise) {
                        let period = st.snTone.getNumber(NumberFormat.UInt16LE, ch * 2)
                        let noiseCh = (ch < 4) ? 3 : 7
                        let driverCh = (ch < 4) ? 2 : 6
                        let isNoiseDriver = (ch == driverCh && (st.snTone.getNumber(NumberFormat.UInt16LE, noiseCh * 2) & 0x03) == 3)
                        if (isNoiseDriver || period <= 1) {
                            vol = 0
                        } else {
                            freq = Math.floor(st.snClock / (32 * period))
                        }
                    } else {
                        let noiseCtrl = st.snTone.getNumber(NumberFormat.UInt16LE, ch * 2)
                        let isWhite = (noiseCtrl & 0x04) != 0
                        let shiftRate = noiseCtrl & 0x03
                        let driverPeriod = st.snTone.getNumber(NumberFormat.UInt16LE, (ch - 1) * 2)
                        if (shiftRate == 0) freq = Math.floor(st.snClock / (32 * 16))
                        else if (shiftRate == 1) freq = Math.floor(st.snClock / (32 * 32))
                        else if (shiftRate == 2) freq = Math.floor(st.snClock / (32 * 64))
                        else freq = driverPeriod > 1 ? Math.floor(st.snClock / (32 * driverPeriod)) : 0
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
                appendInstruction(st, targetTracks, ch, wave, freq, ms, vol)
            }
        }
        // 2. NES 2A03 (Channels 8..11)
        if (st.hasNes) {
            for (let nch = 0; nch < 4; nch++) {
                let wave = 15
                let freq = 0
                let vol = 0
                if (st.nesLen.getUint8(nch) > 0) {
                    if (nch == 0 || nch == 1) {
                        let base = nch * 4
                        let ctrl = st.nesRegs.getUint8(base)
                        let rawV = (ctrl & 0x10) ? (ctrl & 0x0F) : st.nesEnvVol.getUint8(nch)
                        let timer = ((st.nesRegs.getUint8(base + 3) & 0x07) << 8) | st.nesRegs.getUint8(base + 2)
                        if (rawV > 0 && timer >= 8) {
                            wave = DUTY_BUF.getUint8((ctrl >> 6) & 0x03)
                            freq = Math.floor(st.nesClock / (16 * (timer + 1)))
                            vol = Math.floor((rawV / 15) * 1023 * st.volumeScale)
                        }
                    } else if (nch == 2) {
                        let timer = ((st.nesRegs.getUint8(0x0B) & 0x07) << 8) | st.nesRegs.getUint8(0x0A)
                        if (st.nesTriLin > 0 && timer >= 2) {
                            wave = 1
                            freq = Math.floor(st.nesClock / (32 * (timer + 1)))
                            vol = Math.floor(0.8 * 1023 * st.volumeScale)
                        }
                    } else if (nch == 3) {
                        let ctrl = st.nesRegs.getUint8(0x0C)
                        let rawV = (ctrl & 0x10) ? (ctrl & 0x0F) : st.nesEnvVol.getUint8(3)
                        if (rawV > 0) {
                            let modeReg = st.nesRegs.getUint8(0x0E)
                            let isMetallic = (modeReg & 0x80) != 0
                            let period = NES_NOISE_BUF.getNumber(NumberFormat.UInt16LE, (modeReg & 0x0F) * 2)
                            wave = isMetallic ? 4 : 5
                            freq = Math.floor(st.nesClock / period)
                            vol = Math.floor((rawV / 15) * 1023 * st.volumeScale * 0.65)
                        }
                    }
                }
                appendInstruction(st, targetTracks, 8 + nch, wave, freq, ms, vol)
            }
        }
        // 3. Game Boy DMG (Channels 12..15)
        if (st.hasGb) {
            for (let gch = 0; gch < 4; gch++) {
                let wave = 15
                let freq = 0
                let vol = 0
                if (st.gbActive.getUint8(gch)) {
                    if (gch == 0 || gch == 1) {
                        let dutyReg = (gch == 0) ? st.gbRegs.getUint8(0x01) : st.gbRegs.getUint8(0x06)
                        let loReg = (gch == 0) ? st.gbRegs.getUint8(0x03) : st.gbRegs.getUint8(0x08)
                        let hiReg = (gch == 0) ? st.gbRegs.getUint8(0x04) : st.gbRegs.getUint8(0x09)
                        let fVal = ((hiReg & 0x07) << 8) | loReg
                        let rawV = st.gbEnvVol.getUint8(gch)
                        if (rawV > 0 && fVal < 2046) {
                            wave = DUTY_BUF.getUint8((dutyReg >> 6) & 0x03)
                            freq = Math.floor(st.gbClock / (32 * (2048 - fVal)))
                            vol = Math.floor((rawV / 15) * 1023 * st.volumeScale)
                        }
                    } else if (gch == 2) {
                        let levelCode = (st.gbRegs.getUint8(0x0C) >> 5) & 0x03
                        let fVal = ((st.gbRegs.getUint8(0x0E) & 0x07) << 8) | st.gbRegs.getUint8(0x0D)
                        if (levelCode > 0 && fVal < 2046) {
                            let mult = (levelCode == 1) ? 1.0 : (levelCode == 2 ? 0.5 : 0.25)
                            wave = st.gbWaveShape
                            freq = Math.floor(st.gbClock / (64 * (2048 - fVal)))
                            vol = Math.floor(mult * 0.85 * 1023 * st.volumeScale)
                        }
                    } else if (gch == 3) {
                        let rawV = st.gbEnvVol.getUint8(3)
                        if (rawV > 0) {
                            let poly = st.gbRegs.getUint8(0x12)
                            let shift = (poly >> 4) & 0x0F
                            let is7Bit = (poly & 0x08) != 0
                            let divCode = poly & 0x07
                            let div = (divCode == 0) ? 8 : (divCode * 16)
                            if (shift < 14) {
                                wave = is7Bit ? 4 : 5
                                freq = Math.floor(st.gbClock / (div << shift))
                                vol = Math.floor((rawV / 15) * 1023 * st.volumeScale * 0.65)
                            }
                        }
                    }
                }
                appendInstruction(st, targetTracks, 12 + gch, wave, freq, ms, vol)
            }
        }
        // 4. Experimental Sega Genesis YM2612 (Channels 16..21)
        // 4. Tuned Sega Genesis YM2612 (Channels 16..21)
        if (st.hasYm) {
            stepYmEnvelopes(st, ms)
            for (let ych = 0; ych < 6; ych++) {
                let wave = 15
                let freq = 0
                let vol = 0

                if (ych == 5 && st.ymDacEnabled) {
                    if (st.ymDacTriggerMs > 0) {
                        wave = 5
                        freq = 600
                        vol = Math.floor(0.28 * 1023 * st.volumeScale)
                    }
                    appendInstruction(st, targetTracks, 16 + ych, wave, freq, ms, vol)
                    continue
                }

                let fnum = st.ymFnum.getNumber(NumberFormat.UInt16LE, ych * 2)
                if (st.ymEnvPhase.getUint8(ych) > 0 && fnum > 0) {
                    let pBuf = ych >= 3 ? st.ymRegs1 : st.ymRegs0
                    let c = ych % 3
                    let fbAlg = pBuf.getUint8(0xB0 + c)
                    let fb = (fbAlg >> 3) & 0x07
                    let alg = fbAlg & 0x07
                    let carriers = YM_CARRIER_BUF.getUint8(alg)

                    let minCarrierTl = 127
                    let minModTl = 127
                    let carrierMul = 1
                    for (let op = 0; op < 4; op++) {
                        let opOff = YM_OP_BUF.getUint8(op) + c
                        let tl = pBuf.getUint8(0x40 + opOff) & 0x7F
                        if (carriers & (1 << op)) {
                            if (tl <= minCarrierTl) {
                                minCarrierTl = tl
                                let m = pBuf.getUint8(0x30 + opOff) & 0x0F
                                carrierMul = (m == 0) ? 0.5 : m
                            }
                        } else {
                            if (tl < minModTl) minModTl = tl
                        }
                    }

                    let totalAtten = minCarrierTl + st.ymEnvLevel.getUint8(ych)
                    if (totalAtten < 88) {
                        let shift = 21 - st.ymBlock.getUint8(ych)
                        let baseFreq = (st.ymClock * fnum) / (144 * (1 << shift))
                        freq = Math.floor(baseFreq * carrierMul)

                        // Keep sub-bass audible and smooth
                        if (freq > 0 && freq < 55) freq *= 2

                        if (freq > 2500 || alg == 7 || minModTl > 24) {
                            wave = 1 // Triangle: smooth bells, keys, and high leads
                        } else if (minModTl > 10 || fb >= 5) {
                            wave = 2 // Sawtooth: brass and synth strings
                        } else {
                            wave = 15 // 50% Square: punchy bass and leads
                        }

                        let norm = Math.pow(0.92, totalAtten)
                        vol = Math.floor(norm * 1023 * st.volumeScale * 0.75)
                    }
                }
                appendInstruction(st, targetTracks, 16 + ych, wave, freq, ms, vol)
            }
        }
    }
    // --- Instruction Compiler & Queue Helpers ---
    function compileTracks(tracks: Instruction[][], activeChannels: Buffer): Buffer[] {
        let result: Buffer[] = []
        for (let ch = 0; ch < NUM_CHANNELS; ch++) {
            if (!activeChannels.getUint8(ch)) continue
            let list = tracks[ch]
            if (!list || list.length == 0) continue
            let buf = pins.createBuffer(list.length * 12)
            for (let i = 0; i < list.length; i++) {
                let inst = list[i]
                let off = i * 12
                buf.setUint8(off, inst.wave)
                buf.setUint8(off + 1, 0)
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
        for (let i = 0; i < bufs.length; i++) {
            music.queuePlayInstructions(timeDelta, bufs[i])
        }
    }
    /**
    * Stops VGM playback and clears any queued audio.
    */
    //% blockId=vgm_stop
    //% block="stop VGM playback"
    //% weight=90
    export function stopVGM() {
        let pb = getPlaybackState()
        pb.isLooping = false
        pb.repeatLoop = false
        pb.activeLoopBuffers = []
        pb.loopDurationMs = 0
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
        if (volumeScale === undefined) volumeScale = 0.35
        if (loop === undefined) loop = true
        ensureTables()
        stopVGM()
        if (!data || data.length < 18) return
        data = decompressVGZ(data)
        if (!data || data.length < 0x40) return
        let vgmVersion = data.getNumber(NumberFormat.UInt32LE, 0x08)
        let dataOffset = 0x40
        if (vgmVersion >= 0x150) {
            let relOffset = data.getNumber(NumberFormat.UInt32LE, 0x34)
            if (relOffset != 0) dataOffset = 0x34 + relOffset
        }
        let rawSnClock = data.getNumber(NumberFormat.UInt32LE, 0x0C)
        let isT6W28 = (rawSnClock & 0x80000000) != 0
        let snClock = rawSnClock & 0x3FFFFFFF
        let hasSn = (snClock != 0)
        if (snClock == 0) snClock = isT6W28 ? 3072000 : 3579545
        let ymClock = data.getNumber(NumberFormat.UInt32LE, 0x2C) & 0x3FFFFFFF
        let hasYm = (ymClock != 0)
        if (ymClock == 0) ymClock = 7670454
        let gbClock = (vgmVersion >= 0x161 && dataOffset >= 0x84)
            ? (data.getNumber(NumberFormat.UInt32LE, 0x80) & 0x3FFFFFFF) : 0
        let hasGb = (gbClock != 0)
        if (gbClock == 0) gbClock = 4194304
        let nesClock = (vgmVersion >= 0x161 && dataOffset >= 0x88)
            ? (data.getNumber(NumberFormat.UInt32LE, 0x84) & 0x3FFFFFFF) : 0
        let hasNes = (nesClock != 0)
        if (nesClock == 0) nesClock = 1789773
        let relLoopOffset = data.getNumber(NumberFormat.UInt32LE, 0x1C)
        let loopByteOffset = relLoopOffset > 0 ? (0x1C + relLoopOffset) : dataOffset
        let snVol = pins.createBuffer(8)
        snVol.fill(15)
        let ymEnvLevel = pins.createBuffer(6)
        ymEnvLevel.fill(127)
        let introTracks: Instruction[][] = []
        let loopTracks: Instruction[][] = []
        for (let i = 0; i < NUM_CHANNELS; i++) {
            introTracks.push([])
            loopTracks.push([])
        }
        let st: VgmState = {
            volumeScale: volumeScale,
            isT6W28: isT6W28,
            hasPort1: false,
            hasSn: hasSn,
            hasYm: hasYm,
            hasGb: hasGb,
            hasNes: hasNes,
            snClock: snClock,
            ymClock: ymClock,
            gbClock: gbClock,
            nesClock: nesClock,
            snTone: pins.createBuffer(16),
            snVol: snVol,
            snLatchedChan: pins.createBuffer(2),
            snLatchedIsVol: pins.createBuffer(2),
            nesRegs: pins.createBuffer(0x18),
            nesLen: pins.createBuffer(4),
            nesEnvVol: pins.createBuffer(4),
            nesEnvDiv: pins.createBuffer(4),
            nesEnvStart: pins.createBuffer(4),
            nesTriLin: 0,
            nesTriReload: false,
            nesFrameSampleAcc: 0,
            gbRegs: pins.createBuffer(0x30),
            gbActive: pins.createBuffer(4),
            gbLen: pins.createBuffer(8),
            gbEnvVol: pins.createBuffer(4),
            gbEnvTimer: pins.createBuffer(4),
            gbWaveShape: 1,
            gbFrameSampleAcc: 0,
            gbTick: 0,
            ymRegs0: pins.createBuffer(0x100),
            ymRegs1: pins.createBuffer(0x100),
            ymFnum: pins.createBuffer(12),
            ymBlock: pins.createBuffer(6),
            ymKeyOn: pins.createBuffer(6),
            ymEnvLevel: ymEnvLevel,
            ymEnvPhase: pins.createBuffer(6),
            ymDacEnabled: false,
            ymDacTriggerMs: 0,
            ymEnvAcc: 0,
            introTracks: introTracks,
            loopTracks: loopTracks,
            inLoopSection: (loopByteOffset <= dataOffset),
            introMs: 0,
            loopMs: 0,
            sampleRemainder: 0
        }
        let pos = dataOffset
        while (pos < data.length) {
            if (!st.inLoopSection && pos >= loopByteOffset) {
                st.inLoopSection = true
            }
            let cmd = data.getUint8(pos++)
            if (cmd == 0x50) {
                if (pos < data.length) writeSnByte(st, 0, data.getUint8(pos++))
            } else if (cmd == 0x30) {
                if (pos < data.length) writeSnByte(st, 1, data.getUint8(pos++))
            } else if (cmd == 0x52) {
                if (pos + 1 < data.length) {
                    writeYmReg(st, 0, data.getUint8(pos), data.getUint8(pos + 1))
                    pos += 2
                }
            } else if (cmd == 0x53) {
                if (pos + 1 < data.length) {
                    writeYmReg(st, 1, data.getUint8(pos), data.getUint8(pos + 1))
                    pos += 2
                }
            } else if (cmd >= 0x80 && cmd <= 0x8F) {
                if (st.ymDacEnabled && st.ymDacTriggerMs == 0) {
                    st.ymDacTriggerMs = 28
                }
                pushWait(st, cmd & 0x0F)
            } else if (cmd == 0xB3) {
                if (pos + 1 < data.length) {
                    writeGbReg(st, data.getUint8(pos), data.getUint8(pos + 1))
                    pos += 2
                }
            } else if (cmd == 0xB4) {
                if (pos + 1 < data.length) {
                    writeNesReg(st, data.getUint8(pos), data.getUint8(pos + 1))
                    pos += 2
                }
            } else if (cmd == 0x4F || cmd == 0x3F) {
                pos += 1
            } else if (cmd == 0x61) {
                let wait = data.getNumber(NumberFormat.UInt16LE, pos)
                pos += 2
                pushWait(st, wait)
            } else if (cmd == 0x62) {
                pushWait(st, 735)
            } else if (cmd == 0x63) {
                pushWait(st, 882)
            } else if (cmd >= 0x70 && cmd <= 0x7F) {
                pushWait(st, (cmd & 0x0F) + 1)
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
        if (st.isT6W28 || st.hasPort1) {
            st.introTracks[3] = []
            st.loopTracks[3] = []
        }
        let activeChannels = pins.createBuffer(NUM_CHANNELS)
        for (let ch = 0; ch < NUM_CHANNELS; ch++) {
            for (let i = 0; i < st.introTracks[ch].length; i++) {
                if (st.introTracks[ch][i].vol > 0) { activeChannels.setUint8(ch, 1); break }
            }
            if (!activeChannels.getUint8(ch)) {
                for (let i = 0; i < st.loopTracks[ch].length; i++) {
                    if (st.loopTracks[ch][i].vol > 0) { activeChannels.setUint8(ch, 1); break }
                }
            }
        }
        let pb = getPlaybackState()
        let introBuffers = compileTracks(st.introTracks, activeChannels)
        pb.activeLoopBuffers = compileTracks(st.loopTracks, activeChannels)
        pb.loopDurationMs = st.loopMs
        let introMs = st.introMs

        st = null
        introTracks = null
        loopTracks = null
        data = null

        pb.repeatLoop = (loop !== false)

        if (introBuffers.length > 0 && introMs > 0) {
            queueBuffers(introBuffers, 0)
            if (pb.activeLoopBuffers.length > 0 && pb.loopDurationMs > 0) {
                pb.isLooping = true
                pb.nextQueueTimeMs = control.millis() + introMs + 10
            }
        } else if (pb.activeLoopBuffers.length > 0 && pb.loopDurationMs > 0) {
            queueBuffers(pb.activeLoopBuffers, 0)
            if (pb.repeatLoop) {
                pb.isLooping = true
                pb.nextQueueTimeMs = control.millis() + pb.loopDurationMs + 10
            }
        }

        if (!pb.loopHookRegistered) {
            pb.loopHookRegistered = true
            game.onUpdate(function () {
                let s = getPlaybackState()
                if (!s.isLooping || s.loopDurationMs <= 0) return
                let now = control.millis()
                if (now >= s.nextQueueTimeMs) {
                    queueBuffers(s.activeLoopBuffers, 0)
                    if (s.repeatLoop) {
                        s.nextQueueTimeMs += s.loopDurationMs
                    } else {
                        s.isLooping = false
                    }
                }
            })
        }
    }
}