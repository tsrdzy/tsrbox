import { reactive, ref } from 'vue'
import { useCovers } from './useCovers'

/**
 * 全局封面渲染器（并行版）
 * 常驻 POOL_SIZE 个隐藏 ModelViewer，各自持有独立 WebGL 上下文。
 * 单模型封面（上传/刷新）固定用第 0 个；批量重建封面时多个查看器并行渲染，
 * 加载/渲染/编码/保存互相重叠，避免逐个串行等待。
 */
const POOL_SIZE = 3
const mounted = ref(false)

/** 一键重建封面进度（标题栏展示用） */
const regen = reactive({
  running: false,
  current: 0,
  total: 0,
  success: 0,
  failed: 0,
  cancelled: false
})

let cancelRequested = false

function cancelRegen() {
  if (regen.running) cancelRequested = true
}

function createViewer() {
  return reactive({
    buffer: null,
    fileType: '',
    auxFiles: [],
    viewParams: null
  })
}

// 数组本身是静态的（创建后不再增删），元素是 reactive 对象，模板绑定可直接响应
const viewers = Array.from({ length: POOL_SIZE }, createViewer)
const viewerInstances = new Array(POOL_SIZE).fill(null)
const pendings = Array.from({ length: POOL_SIZE }, () => ({ resolve: null, reject: null, timer: null }))

function setViewer(index, instance) {
  viewerInstances[index] = instance || null
}

function base64ToUint8Array(base64) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function settle(index) {
  const pending = pendings[index]
  pending.resolve = null
  pending.reject = null
  if (pending.timer) {
    clearTimeout(pending.timer)
    pending.timer = null
  }
}

/** 在指定查看器上渲染并截图 */
function renderOn(index, base64, type, aux = [], params = null) {
  return new Promise((resolve, reject) => {
    const pending = pendings[index]
    if (pending.reject) {
      pending.reject(new Error('渲染被新任务取代'))
      settle(index)
    }
    pending.resolve = resolve
    pending.reject = reject
    mounted.value = true
    const v = viewers[index]
    // buffer 引用每次必新 → 触发 ModelViewer 内部 watch 重新加载（不重建组件）
    v.auxFiles = aux || []
    v.viewParams = params || null
    v.fileType = type
    v.buffer = base64ToUint8Array(base64)
    pending.timer = setTimeout(() => {
      if (pending.reject) {
        pending.reject(new Error('模型渲染超时'))
        settle(index)
      }
    }, 30000)
  })
}

/** 渲染单个模型并截图（上传页/刷新单个封面使用第 0 个查看器） */
function renderModelForCover(base64, type, aux = [], params = null) {
  return renderOn(0, base64, type, aux, params)
}

function onViewerLoaded(index, payload) {
  const pending = pendings[index]
  if (!pending.resolve) return
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      let cover = null
      try {
        // 有 idle 动画时按 idle 姿态截图
        cover = viewerInstances[index]?.captureCover?.() || viewerInstances[index]?.captureThumbnail() || null
      } catch (e) {
        console.warn('封面截图失败:', e)
      }
      const resolve = pending.resolve
      settle(index)
      resolve({
        dimensions: payload?.dimensions || { x: 0, y: 0, z: 0 },
        animationCount: payload?.animationCount || 0,
        cover
      })
    })
  })
}

function onViewerError(index, err) {
  const pending = pendings[index]
  if (!pending.reject) return
  const reject = pending.reject
  settle(index)
  reject(err instanceof Error ? err : new Error(String(err)))
}

/** 一键重建全部模型封面（多查看器并行，后台运行，切换页面不中断） */
async function regenerateAll(models) {
  if (regen.running || !models?.length) return null
  cancelRequested = false
  Object.assign(regen, {
    running: true,
    current: 0,
    total: models.length,
    success: 0,
    failed: 0,
    cancelled: false
  })
  const covers = useCovers()
  let cursor = 0

  async function worker(viewerIndex) {
    while (true) {
      if (cancelRequested) {
        regen.cancelled = true
        return
      }
      const index = cursor++
      if (index >= models.length) return
      const m = models[index]
      regen.current++
      try {
        const res = await window.api.models.loadFile({
          id: String(m.id),
          fileName: String(m.fileName),
          fileType: String(m.fileType),
          files: JSON.parse(JSON.stringify(m.files || []))
        })
        const rendered = await renderOn(
          viewerIndex,
          res.dataBase64,
          m.fileType,
          JSON.parse(JSON.stringify(res.auxFiles || []))
        )
        if (rendered.cover) {
          await window.api.models.saveImage(String(m.id), 'cover', rendered.cover)
          covers.setCover(m.id, rendered.cover)
          m.cover = true
        }
        regen.success++
      } catch (e) {
        regen.failed++
        console.warn('[RegenCovers] 失败:', m.fileName, e)
      }
    }
  }

  const count = Math.min(POOL_SIZE, models.length)
  await Promise.all(Array.from({ length: count }, (_, i) => worker(i)))
  regen.running = false
  return { success: regen.success, failed: regen.failed, cancelled: regen.cancelled }
}

export function useCoverRenderer() {
  return {
    mounted,
    viewers,
    setViewer,
    regen,
    cancelRegen,
    renderModelForCover,
    onViewerLoaded,
    onViewerError,
    regenerateAll
  }
}
