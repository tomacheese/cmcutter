import { execSync, spawn } from 'node:child_process'
import config from './lib/config'
import fs from 'node:fs'
import path from 'node:path'
import { EPGStation } from './lib/epgstation'
import {
  completeEncoding,
  waitForProcessClose,
  type ProcessCloseResult,
} from './lib/encoding-completion'
import { Logger } from '@book000/node-utils'
import { enqueueNotification, flushNotifications } from './lib/outbox'
import { resolveInside } from './lib/safe-path'
import {
  addEncoded,
  assertEncodedDataWritable,
  checkLatest,
  formatBytes,
  getJLSECommand,
  getNotificationOutboxFile,
  getTSFiles,
  isEncoded,
  msToTime,
  processFileName,
  sendDiscordMessage,
} from './lib/utlis'

const tsFilesDirPath = config.get<string>('tsFilesDirPath')
const outputDirPath = config.get<string>('outputDirPath')
const outboxFile = getNotificationOutboxFile()

/**
 * Sends pending outbox notifications to Discord. Send failures do not throw.
 */
async function flushOutbox(logger: Logger): Promise<void> {
  const { failed } = await flushNotifications(outboxFile, (message) =>
    sendDiscordMessage(message.content, message.embed)
  )
  if (failed > 0) {
    logger.warn(`⚠️ ${failed} notification(s) remain in the outbox`)
  }
}

async function main(): Promise<void> {
  const logger = Logger.configure('main')
  if (!(await checkLatest())) {
    logger.info('🆕 New version was found. Please update and restart it.')
    execSync('git pull')
    // eslint-disable-next-line unicorn/no-process-exit
    process.exit(1)
  }

  await flushOutbox(logger)
  assertEncodedDataWritable()

  const epg = new EPGStation()
  logger.info('📡 Fetch EPGStation Recorded')
  const rawRecordeds = await epg.getRecordeds()
  logger.info('📡 Fetch EPGStation Recording')
  const recordings = await epg.getRecordings()

  const recordeds = [...rawRecordeds, ...recordings]

  logger.info('📡 Fetch EPGStation Channels')
  const channels = await epg.getChannels()

  const files = getTSFiles(tsFilesDirPath, '')

  for (const file of files) {
    if (isEncoded(file)) {
      logger.info(`✅ ${file.name} is encoded`)
      continue
    }

    const result = await processFileName(recordeds, channels, file)
    if (result === null) {
      logger.warn(`❌ ${file.name} is get recorded failed`)
      continue
    }
    const { dirname, filename } = result
    logger.info(`📁 Dirname: ${dirname}`)
    logger.info(`📄 Filename: ${filename}`)
    if (filename === null) {
      logger.warn(`❌ ${file.name}: dirname or filename is null. Skip`)
      continue
    }

    let outputDir: string
    try {
      outputDir = file.dirname.startsWith('anime')
        ? resolveInside(path.join(outputDirPath, 'anime'), dirname)
        : path.join(outputDirPath, file.dirname)
    } catch (error) {
      logger.error(
        `❌ ${file.name}: unsafe output directory: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      continue
    }
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true })
    }

    const jlseCmd = getJLSECommand(file.path, outputDir, filename)
    logger.info(`🚀 JLSE Command: /usr/bin/jlse ${jlseCmd.join(' ')}`)

    const jlseStartTime = performance.now()
    const jlseProcess = spawn('/usr/bin/jlse', jlseCmd)
    const closePromise = waitForProcessClose(jlseProcess)
    logger.info(`🔢 Process ID: ${process.pid}`)
    logger.info(`🔢 Child Process ID: ${jlseProcess.pid}`)

    jlseProcess.stdout.on('data', (chunk: { toString: () => string }) => {
      const strChunk = chunk.toString().trim()
      if (strChunk.trim().length === 0) return
      if (strChunk.trimEnd().endsWith('%') || strChunk.trim().endsWith('\r')) {
        process.stdout.write('\r' + strChunk.trim())
      } else {
        logger.info(strChunk.trim())
      }
    })
    jlseProcess.stderr.on('data', (chunk: { toString: () => string }) => {
      const strChunk = chunk.toString().trim()
      if (strChunk.trim().length === 0) return
      if (strChunk.trimEnd().endsWith('%') || strChunk.trim().endsWith('\r')) {
        process.stdout.write('\r' + strChunk.trim())
      } else {
        logger.error(strChunk.trim())
      }
    })

    let closeResult: ProcessCloseResult
    try {
      closeResult = await closePromise
    } catch (error) {
      logger.error(
        `❌ ${file.name}: failed to start jlse: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      continue
    }
    const jlseEndTime = performance.now()
    logger.info(`🔢 Exit Code: ${closeResult.code}`)
    if (closeResult.signal !== null) {
      logger.info(`🔢 Signal: ${closeResult.signal}`)
    }
    const completed = await completeEncoding(closeResult, async () => {
      const outputPath = path.join(outputDir, filename) + '.mp4'
      let fileSize = '不明'
      try {
        fileSize = formatBytes(fs.statSync(outputPath).size)
      } catch (error) {
        logger.warn(
          `❗ ${file.name}: failed to get output file size: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }

      // Persist the notification before marking the file as encoded, so a notification is never lost after the file is recorded as processed
      enqueueNotification(outboxFile, {
        id: file.dirname + '/' + file.name,
        message: {
          content: '',
          embed: {
            title: `CMカット完了`,
            description: `\`${file.name}\` を CMカットしました`,
            fields: [
              { name: '出力先', value: outputPath },
              { name: 'ファイルサイズ', value: fileSize },
              {
                name: 'エンコード処理時間',
                value: msToTime(jlseEndTime - jlseStartTime),
              },
            ],
          },
        },
        createdAt: new Date().toISOString(),
      })
      addEncoded(file)

      await flushOutbox(logger)
    })
    if (!completed) {
      logger.error(`❌ ${file.name} is encoding failed`)
    }
  }
}

;(async (): Promise<void> => {
  await main()
})()
