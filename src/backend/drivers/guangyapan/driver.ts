// GuangYaPan (光亚盘) driver
// Ported from: OpenList-Backends/drivers/guangyapan
import {
  StorageDriver,
  FileItem,
  calcFileType,
} from "../../internal/driver/base"
import { sortFileItems } from "../../internal/driver/sort"
import { hmacSha1Base64 } from "../../pkg/crypto"
import {
  GuangYaPanAddition,
  GuangYaPanStateChanges,
  GypFileItem,
} from "./types"
import {
  GuangYaPanClient,
  normalizeDeviceID,
  normalizePhoneE164,
  randomDeviceID,
  unixOrNow,
} from "./util"

export function normalizeGuangYaPanAddition(a: any): GuangYaPanAddition {
  const norm = { ...(a || {}) } as any
  norm.client_id = (norm.client_id || "").trim()
  norm.device_id = normalizeDeviceID(norm.device_id || "")
  if (!norm.device_id) norm.device_id = randomDeviceID()
  norm.device_sign = (norm.device_sign || "").trim() || "wdi10." + norm.device_id
  norm.page_size = Number(norm.page_size || 100)
  norm.order_by = Number(norm.order_by === undefined ? 3 : norm.order_by)
  norm.sort_type = Number(norm.sort_type === undefined ? 1 : norm.sort_type)
  norm.root_folder_path = (norm.root_folder_path || "").trim()
  norm.access_token = (norm.access_token || "").trim()
  norm.refresh_token = (norm.refresh_token || "").trim()
  norm.phone_number = normalizePhoneE164(norm.phone_number || "")
  norm.verify_code = (norm.verify_code || "").trim()
  norm.verification_id = (norm.verification_id || "").trim()
  norm.captcha_token = (norm.captcha_token || "").trim()
  norm.send_code = norm.send_code === true || norm.send_code === "true"
  return norm as GuangYaPanAddition
}

function gypFileToItem(f: GypFileItem): FileItem {
  const isDir = f.resType === 2
  return {
    name: f.fileName,
    size: isDir ? 0 : f.fileSize || 0,
    is_dir: isDir,
    modified: unixOrNow(f.utime),
    created: unixOrNow(f.ctime),
    sign: f.fileId,
    type: calcFileType(f.fileName, isDir),
  }
}

function normalizeOSSEndpoint(endpoint: string, bucket: string): string {
  let ep = (endpoint || "").trim()
  if (!ep) return ep
  if (!ep.startsWith("http://") && !ep.startsWith("https://")) ep = "https://" + ep
  let u: URL
  try {
    u = new URL(ep)
  } catch {
    return ep
  }
  let host = u.host
  if (bucket && host.startsWith(bucket + ".")) host = host.slice(bucket.length + 1)
  u.host = host
  return u.toString().replace(/\/+$/, "")
}

// 模块级缓存：Worker isolate 存活期间跨请求复用，避免播放器每次 range 请求都
// 重新逐级列目录 + 解析直链（实测一次 7-8 秒，导致网页播放一直转圈）。
const sharedIdCache = new Map<string, string>()
const downloadUrlCache = new Map<string, { url: string; exp: number }>()
let lastTokenValidateAt = 0

export class GuangYaPanDriver implements StorageDriver {
  private addition: GuangYaPanAddition
  private client: GuangYaPanClient
  private idCache = sharedIdCache

  constructor(
    addition: any,
    onStateChanged?: (changes: GuangYaPanStateChanges) => Promise<void>,
  ) {
    this.addition = normalizeGuangYaPanAddition(addition)
    this.client = new GuangYaPanClient(this.addition)
    this.client.onStateChanged = onStateChanged
    this.onStateChanged = onStateChanged
  }

  // 回写短信发送后暂存的 verification_id 等一次性字段
  private onStateChanged?: (changes: GuangYaPanStateChanges) => Promise<void>

  async init(): Promise<void> {
    if (!this.addition.client_id) throw new Error("client_id is required")

    // 认证优先级与 Go 版一致：access_token -> refresh_token -> 短信登录
    if (this.addition.access_token) {
      // 播放时每个 range 请求都会 init，token 校验 5 分钟内只做一次
      if (Date.now() - lastTokenValidateAt < 5 * 60 * 1000) return
      try {
        await this.client.validateToken()
        lastTokenValidateAt = Date.now()
        return
      } catch {
        this.addition.access_token = ""
      }
    }
    if (this.addition.refresh_token) {
      await this.client.refresh()
      await this.client.validateToken()
      return
    }

    // 两阶段短信登录：
    // 1) phone + verify_code 齐全：完成登录并保存 token
    // 2) 仅 phone + send_code=true：发送验证码并暂存 verification_id，
    //    init 成功返回，待用户填入 verify_code 后再次保存完成登录
    if (this.addition.phone_number) {
      // send_code 优先于残留的旧 verify_code：显式发码时先发码并暂存
      // verification_id，避免旧验证码抢先走登录分支导致配对错位
      if (this.addition.send_code) {
        // 显式发送动作总是重新获取 verification_id
        await this.client.ensureCaptchaToken(false)
        const verificationId = await this.client.requestVerificationID()
        this.addition.verification_id = verificationId
        this.addition.verify_code = ""
        this.addition.send_code = false
        await this.onStateChanged?.({
          verification_id: verificationId,
          verify_code: "",
          send_code: false,
        })
        return
      }
      if (this.addition.verify_code) {
        await this.client.loginBySMSCode(
          this.addition.verify_code,
          this.addition.verification_id || "",
        )
        this.addition.verify_code = ""
        this.addition.verification_id = ""
        this.addition.send_code = false
        await this.client.validateToken()
        return
      }
      throw new Error(
        "login failed: phone_number provided, set send_code=true to receive SMS, then fill verify_code and save again",
      )
    }
    throw new Error(
      "login failed: provide a valid access_token, or refresh_token, or phone_number (+ send_code/verify_code for SMS login)",
    )
  }

  private cleanPath(p: string): string {
    const s = "/" + (p || "").split("/").filter(Boolean).join("/")
    return s === "/" ? "/" : s
  }

  private joinPath(parent: string, name: string): string {
    return parent === "/" ? `/${name}` : `${parent}/${name}`
  }

  private async resolveId(path: string): Promise<string> {
    const clean = this.cleanPath(path)
    if (clean === "/") return "" // 光亚盘根目录 ID 为空串
    const cached = this.idCache.get(clean)
    if (cached) return cached

    const segs = clean.split("/").filter(Boolean)
    let curId = ""
    let curPath = "/"
    for (const seg of segs) {
      const resp = await this.client.getFileList(
        curId,
        this.addition.page_size,
        this.addition.order_by,
        this.addition.sort_type,
      )
      const found = resp.data?.list?.find(
        (i) => i.fileName === seg && i.resType === 2,
      )
      if (!found) throw new Error(`folder not found: ${seg}`)
      curId = found.fileId
      curPath = this.joinPath(curPath, seg)
      this.idCache.set(curPath, curId)
    }
    return curId
  }

  /** 解析任意条目（文件或文件夹）的 ID，末段不限定为文件夹 */
  private async resolveItemId(path: string): Promise<string> {
    const clean = this.cleanPath(path)
    if (clean === "/") return ""
    const cached = this.idCache.get(clean)
    if (cached) return cached

    const parentPath = clean.split("/").slice(0, -1).join("/") || "/"
    const name = clean.split("/").pop() || ""
    const parentId = await this.resolveId(parentPath)
    const resp = await this.client.getFileList(
      parentId,
      this.addition.page_size,
      this.addition.order_by,
      this.addition.sort_type,
    )
    const found = resp.data?.list?.find((i) => i.fileName === name)
    if (!found) throw new Error(`item not found: ${name}`)
    this.idCache.set(clean, found.fileId)
    return found.fileId
  }

  async list(virtualPath: string, physicalPath: string): Promise<FileItem[]> {
    const clean = this.cleanPath(physicalPath)
    // 目录列表走 Cache API 缓存 5 分钟：Worker 在海外，每次向光鸭列目录
    // 要十几秒，访客连目录都进不去。缓存后同一目录秒开。
    const cacheKey = new Request(
      "https://guangyapan-cache.local/list" + encodeURIComponent(clean),
    )
    try {
      const hit = await (globalThis as any).caches?.default?.match(cacheKey)
      if (hit) {
        const items = (await hit.json()) as FileItem[]
        for (const it of items) {
          if (it.sign) this.idCache.set(this.joinPath(clean, it.name), it.sign)
        }
        return items
      }
    } catch {}
    const id = await this.resolveId(physicalPath)
    const result: FileItem[] = []

    for (let page = 0; page < 10000; page++) {
      const resp = await this.client.getFileList(
        id,
        this.addition.page_size,
        this.addition.order_by,
        this.addition.sort_type,
      )
      const list = resp.data?.list || []
      for (const f of list) {
        this.idCache.set(this.joinPath(clean, f.fileName), f.fileId)
        result.push(gypFileToItem(f))
      }
      if (list.length < this.addition.page_size) break
      if (resp.data?.total > 0 && result.length >= resp.data.total) break
    }

    const sorted = sortFileItems(result, "name", "asc")
    try {
      await (globalThis as any).caches?.default?.put(
        cacheKey,
        new Response(JSON.stringify(sorted), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "max-age=300",
          },
        }),
      )
    } catch {}
    return sorted
  }

  async get(virtualPath: string, physicalPath: string): Promise<FileItem> {
    const clean = this.cleanPath(physicalPath)
    const name = clean.split("/").filter(Boolean).pop() || "root"
    if (clean === "/") {
      return {
        name: "root",
        size: 0,
        is_dir: true,
        modified: new Date().toISOString(),
        sign: "",
        type: 1,
      }
    }

    const cachedId = this.idCache.get(clean)
    const cachedUrl = cachedId ? downloadUrlCache.get(cachedId) : undefined
    if (cachedId && cachedUrl && cachedUrl.exp > Date.now()) {
      return {
        name,
        size: 0,
        is_dir: false,
        modified: new Date().toISOString(),
        sign: cachedId,
        type: calcFileType(name, false),
        raw_url: cachedUrl.url,
      }
    }
    const parentPath = clean.split("/").slice(0, -1).join("/") || "/"
    const parentId = await this.resolveId(parentPath)
    const resp = await this.client.getFileList(
      parentId,
      this.addition.page_size,
      this.addition.order_by,
      this.addition.sort_type,
    )
    const found = resp.data?.list?.find((i) => i.fileName === name)
    if (!found) throw new Error("file not found")

    const isDir = found.resType === 2
    let rawUrl = ""
    let rawUrlError = ""
    if (!isDir) {
      try {
        const hit = downloadUrlCache.get(found.fileId)
        if (hit && hit.exp > Date.now()) {
          rawUrl = hit.url
        } else {
          rawUrl = await this.client.getDownloadURL(found.fileId)
          if (rawUrl) downloadUrlCache.set(found.fileId, { url: rawUrl, exp: Date.now() + 10 * 60 * 1000 })
        }
      } catch (e: any) {
        // 直链解析失败不吞掉整个 get()：把原因带回给 raw 路由展示，
        // 避免"该存储驱动未返回下载链接（raw_url 为空）"这种无上下文的报错（#214）
        rawUrlError = `[GuangYaPan] ${e?.message || "failed to resolve download url"}`
      }
    }
    this.idCache.set(clean, found.fileId)

    return {
      ...gypFileToItem(found),
      raw_url: rawUrl,
      ...(rawUrlError ? { raw_url_error: rawUrlError } : {}),
    }
  }

  async mkdir(virtualPath: string, physicalPath: string): Promise<void> {
    const clean = this.cleanPath(physicalPath)
    const parentPath = clean.split("/").slice(0, -1).join("/") || "/"
    const dirName = clean.split("/").pop() || ""
    const parentId = await this.resolveId(parentPath)
    await this.client.postAPI("/nd.bizuserres.s/v1/file/create_dir", {
      parentId,
      dirName,
    })
  }

  async rename(
    virtualPath: string,
    physicalPath: string,
    newName: string,
  ): Promise<void> {
    const id = await this.resolveItemId(physicalPath)
    await this.client.postAPI("/nd.bizuserres.s/v1/file/rename", {
      fileId: id,
      newName,
    })
  }

  async move(
    srcDir: string,
    dstDir: string,
    names: string[],
    srcPhys: string,
    dstPhys: string,
  ): Promise<void> {
    const srcId = await this.resolveItemId(srcPhys)
    const dstParent =
      this.cleanPath(dstPhys).split("/").slice(0, -1).join("/") || "/"
    const dstId = await this.resolveId(dstParent)
    const out = await this.client.postAPI<{ data?: { taskId?: string } }>(
      "/nd.bizuserres.s/v1/file/move_file",
      { fileIds: [srcId], parentId: dstId },
    )
    if (out?.data?.taskId) await this.client.waitTaskDone(out.data.taskId)
  }

  async copy(
    srcDir: string,
    dstDir: string,
    names: string[],
    srcPhys: string,
    dstPhys: string,
  ): Promise<void> {
    const srcId = await this.resolveItemId(srcPhys)
    const dstParent =
      this.cleanPath(dstPhys).split("/").slice(0, -1).join("/") || "/"
    const dstId = await this.resolveId(dstParent)
    const out = await this.client.postAPI<{ data?: { taskId?: string } }>(
      "/nd.bizuserres.s/v1/file/copy_file",
      { fileIds: [srcId], parentId: dstId },
    )
    if (out?.data?.taskId) await this.client.waitTaskDone(out.data.taskId)
  }

  async remove(
    virtualPath: string,
    physicalPath: string,
    names: string[],
  ): Promise<void> {
    const id = await this.resolveItemId(physicalPath)
    const out = await this.client.postAPI<{ data?: { taskId?: string } }>(
      "/nd.bizuserres.s/v1/file/delete_file",
      { fileIds: [id] },
    )
    if (out?.data?.taskId) await this.client.waitTaskDone(out.data.taskId)
  }

  async put(
    virtualPath: string,
    physicalPath: string,
    content: Uint8Array,
  ): Promise<void> {
    const clean = this.cleanPath(physicalPath)
    const parentPath = clean.split("/").slice(0, -1).join("/") || "/"
    const fileName = clean.split("/").pop() || "upload"
    const parentId = await this.resolveId(parentPath)

    const bytes = new Uint8Array(content)
    const md5sum = GuangYaPanClient.md5(bytes)

    const { data: token, alreadyDone } = await this.client.getUploadToken(
      parentId,
      fileName,
      bytes.length,
      md5sum,
    )
    const taskId = token?.taskId || ""

    // 秒传命中：无需真实上传，直接等待后端完成登记
    if (alreadyDone) {
      if (!taskId) throw new Error("instant upload returns empty task id")
      await this.client.waitUploadTaskInfo(taskId)
      return
    }

    // 实时接口把 OSS 临时凭据嵌套在 data.creds 下，而不是平铺在 data 上。
    // 早期实现按平铺读取，导致 accessKeyID/secretAccessKey 恒为 undefined，
    // 上传一律抛 "upload token is incomplete"。这里优先取 creds，并保留平铺回退。
    const creds = token?.creds || ({} as any)
    const accessKeyID = creds.accessKeyID || token?.accessKeyID || ""
    const secretAccessKey = creds.secretAccessKey || token?.secretAccessKey || ""
    const sessionToken = creds.sessionToken || token?.sessionToken || ""

    if (
      !token.objectPath ||
      !token.bucketName ||
      !token.endPoint ||
      !accessKeyID ||
      !secretAccessKey
    ) {
      throw new Error("upload token is incomplete")
    }

    // 单次 PUT 上传（<5GB）；大文件分片上传未在本移植版本中实现
    const endpoint = normalizeOSSEndpoint(token.endPoint, token.bucketName)
    const uploadURL = `https://${token.bucketName}.${new URL(endpoint).host}/${token.objectPath.replace(/^\/+/, "")}`

    const dateStr = new Date().toUTCString()
    const contentType = "application/octet-stream"
    const ossHeaders = sessionToken
      ? `x-oss-security-token:${sessionToken}\n`
      : ""
    const canonicalizedResource = `/${token.bucketName}/${token.objectPath.replace(/^\/+/, "")}`
    const stringToSign =
      `PUT\n\n${contentType}\n${dateStr}\n${ossHeaders}${canonicalizedResource}`
    const signature = await hmacSha1Base64(stringToSign, secretAccessKey)
    const authorization = `OSS ${accessKeyID}:${signature}`

    const headers: Record<string, string> = {
      "Content-Type": contentType,
      Date: dateStr,
      Authorization: authorization,
    }
    if (sessionToken) {
      headers["x-oss-security-token"] = sessionToken
    }

    const res = await fetch(uploadURL, {
      method: "PUT",
      headers,
      body: bytes,
    })
    if (!res.ok) {
      throw new Error(`OSS upload failed: ${res.status} ${await res.text()}`)
    }

    if (taskId) await this.client.waitUploadTaskInfo(taskId)
  }
}
