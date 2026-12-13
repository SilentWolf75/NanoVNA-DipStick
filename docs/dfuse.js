// Minimal WebUSB DfuSe implementation for STM32 DFU bootloaders (0483:df11).

const DFU = {
  DETACH: 0x00,
  DNLOAD: 0x01,
  UPLOAD: 0x02,
  GETSTATUS: 0x03,
  CLRSTATUS: 0x04,
  GETSTATE: 0x05,
  ABORT: 0x06,
};

const DFU_STATE = {
  APP_IDLE: 0,
  APP_DETACH: 1,
  DFU_IDLE: 2,
  DFU_DNLOAD_SYNC: 3,
  DFU_DNBUSY: 4,
  DFU_DNLOAD_IDLE: 5,
  DFU_MANIFEST_SYNC: 6,
  DFU_MANIFEST: 7,
  DFU_MANIFEST_WAIT_RESET: 8,
  DFU_UPLOAD_IDLE: 9,
  DFU_ERROR: 10,
};

const DFUSE_CMD = {
  SET_ADDRESS_POINTER: 0x21,
  ERASE_PAGE: 0x41,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DfuSeDevice {
  constructor(usbDevice) {
    this.device = usbDevice;
    this.iface = 0;
    this.alt = 0;
    this.transferSize = 2048;
  }

  async open() {
    await this.device.open();
    if (this.device.configuration === null) {
      await this.device.selectConfiguration(1);
    }

    // Find DFU interface (class 0xFE, subclass 0x01)
    for (const iface of this.device.configuration.interfaces) {
      for (const alt of iface.alternates) {
        if (alt.interfaceClass === 0xfe && alt.interfaceSubclass === 0x01) {
          this.iface = iface.interfaceNumber;
          if (alt.alternateSetting === 0) {
            this.alt = 0;
            break;
          }
        }
      }
    }

    await this.device.claimInterface(this.iface);
    await this.device.selectAlternateInterface(this.iface, this.alt);
    await this.ensureIdle();
  }

  async close() {
    try {
      await this.device.releaseInterface(this.iface);
    } catch (_) {}
    try {
      await this.device.close();
    } catch (_) {}
  }

  async controlOut(request, value = 0, data = new Uint8Array(0)) {
    const res = await this.device.controlTransferOut(
      {
        requestType: "class",
        recipient: "interface",
        request,
        value,
        index: this.iface,
      },
      data
    );
    if (res.status !== "ok") {
      throw new Error(`USB controlOut failed: ${res.status}`);
    }
  }

  async controlIn(request, value, length) {
    const res = await this.device.controlTransferIn(
      {
        requestType: "class",
        recipient: "interface",
        request,
        value,
        index: this.iface,
      },
      length
    );
    if (res.status !== "ok") {
      throw new Error(`USB controlIn failed: ${res.status}`);
    }
    return new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
  }

  async getStatus() {
    const d = await this.controlIn(DFU.GETSTATUS, 0, 6);
    return {
      status: d[0],
      pollTimeout: d[1] | (d[2] << 8) | (d[3] << 16),
      state: d[4],
      iString: d[5],
    };
  }

  async clearStatus() {
    await this.controlOut(DFU.CLRSTATUS, 0);
  }

  async abort() {
    await this.controlOut(DFU.ABORT, 0);
  }

  async ensureIdle() {
    let st = await this.getStatus();
    if (st.state === DFU_STATE.DFU_ERROR) {
      await this.clearStatus();
      st = await this.getStatus();
    } else if (st.state !== DFU_STATE.DFU_IDLE) {
      await this.abort();
      st = await this.getStatus();
    }
    if (st.state !== DFU_STATE.DFU_IDLE) {
      throw new Error(`Unexpected DFU state: ${st.state} (status ${st.status})`);
    }
  }

  async pollUntilIdle(expectedState = DFU_STATE.DFU_DNLOAD_IDLE) {
    while (true) {
      const st = await this.getStatus();
      if (st.state === DFU_STATE.DFU_DNBUSY || st.state === DFU_STATE.DFU_MANIFEST) {
        await sleep(Math.max(st.pollTimeout, 5));
        continue;
      }
      if (st.state === DFU_STATE.DFU_ERROR) {
        throw new Error(`DFU error status=${st.status}`);
      }
      if (st.state === expectedState || st.state === DFU_STATE.DFU_IDLE) {
        return st;
      }
      await sleep(Math.max(st.pollTimeout, 5));
    }
  }

  async dfuseCommand(cmd, addr) {
    const payload = new Uint8Array([
      cmd,
      addr & 0xff,
      (addr >> 8) & 0xff,
      (addr >> 16) & 0xff,
      (addr >> 24) & 0xff,
    ]);
    await this.controlOut(DFU.DNLOAD, 0, payload);
    await this.pollUntilIdle(DFU_STATE.DFU_DNLOAD_IDLE);
  }

  async eraseRange(startAddr, byteLength, pageSize = 2048, onProgress = null) {
    const totalPages = Math.ceil(byteLength / pageSize);
    for (let i = 0; i < totalPages; i++) {
      const addr = startAddr + i * pageSize;
      await this.dfuseCommand(DFUSE_CMD.ERASE_PAGE, addr);
      if (onProgress) onProgress(i + 1, totalPages, addr);
    }
  }

  async writeRange(startAddr, data, onProgress = null) {
    const xfer = this.transferSize;
    const totalBlocks = Math.ceil(data.length / xfer);
    for (let i = 0; i < totalBlocks; i++) {
      const offset = i * xfer;
      const addr = startAddr + offset;
      const chunk = data.subarray(offset, Math.min(offset + xfer, data.length));
      await this.dfuseCommand(DFUSE_CMD.SET_ADDRESS_POINTER, addr);
      await this.controlOut(DFU.DNLOAD, 2, chunk);
      await this.pollUntilIdle(DFU_STATE.DFU_DNLOAD_IDLE);
      if (onProgress) onProgress(offset + chunk.length, data.length);
    }
  }

  async leave() {
    await this.controlOut(DFU.DNLOAD, 0, new Uint8Array(0));
    try {
      await this.getStatus();
    } catch (_) {
      // Device may reset immediately on manifest
    }
  }

  async readRange(startAddr, byteLength, onProgress = null) {
    await this.ensureIdle();
    await this.dfuseCommand(DFUSE_CMD.SET_ADDRESS_POINTER, startAddr);
    await this.abort();
    await this.ensureIdle();

    const out = new Uint8Array(byteLength);
    const xfer = this.transferSize;
    let offset = 0;
    let blockNum = 2;

    while (offset < byteLength) {
      const len = Math.min(xfer, byteLength - offset);
      const chunk = await this.controlIn(DFU.UPLOAD, blockNum, len);
      out.set(chunk, offset);
      offset += chunk.length;
      blockNum++;
      if (onProgress) onProgress(offset, byteLength);
      if (chunk.length < len) break;
    }

    await this.abort();
    return out;
  }
}
