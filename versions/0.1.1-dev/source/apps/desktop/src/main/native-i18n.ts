import type { UiLocale, UpdateStatus } from '@aion/ipc-contracts';

export interface NativeMessages {
  readonly trayOpen: string;
  readonly trayCheckUpdates: string;
  readonly trayQuit: string;
  readonly trayTooltip: string;
  readonly updaterUnavailablePackagedOnly: string;
  readonly updaterUnavailablePlatform: string;
  readonly updaterUnavailableMacosUnsigned: string;
  readonly updaterDownloadOpenFailed: string;
  updaterDownloadPackage(version: string): string;
  trayDownloadPackage(version: string): string;
  trayManualRelease(version: string): string;
  readonly updaterUnavailableTransactionAuthority: string;
  readonly updaterUnavailableAionChannel: string;
  readonly updaterAuthorityChecking: string;
  readonly updaterCheckTitle: string;
  readonly updaterUnavailable: string;
  readonly updaterAlreadyChecking: string;
  readonly updaterChecking: string;
  readonly updaterCheckFailed: string;
  readonly updaterInstallWaiting: string;
  readonly updaterInstallConfirmTitle: string;
  updaterInstallConfirmMessage(version: string): string;
  readonly updaterInstallConfirmDetail: string;
  readonly updaterInstallConfirm: string;
  readonly updaterInstallFailedTitle: string;
  readonly updaterInstallFailedMessage: string;
  readonly updaterInstallWaitUnverifiable: string;
  readonly updaterTunnelStopFailedTitle: string;
  readonly updaterTunnelStopFailedMessage: string;
  readonly updaterAvailableTitle: string;
  readonly updaterManualReleaseTitle: string;
  updaterManualReleaseMessage(version: string): string;
  readonly updaterManualReleaseDetail: string;
  readonly updaterManualReleaseOpen: string;
  readonly ok: string;
  readonly cancel: string;
  readonly shutdownBlockedTitle: string;
  readonly shutdownBlockedMessage: string;
  readonly factoryResetTitle: string;
  readonly factoryResetMessage: string;
  readonly factoryResetDetail: string;
  readonly factoryResetConfirm: string;
  readonly logStatus: string;
  readonly logCapturedRowUnavailable: string;
  readonly logTime: string;
  readonly logLevel: string;
  readonly logMessage: string;
  readonly logSource: string;
  readonly logWorkspace: string;
  readonly logSession: string;
  readonly logTechnical: string;
  readonly logWorkLogTitle: string;
  readonly logExported: string;
  readonly logRows: string;
  updateAvailableStatus(version: string): string;
  updateAvailableDialog(version: string): string;
  updateDownloadingStatus(version: string | null, percent: number | null): string;
  updateCurrentStatus(version: string): string;
  updateCurrentDialog(version: string): string;
  updateReadyStatus(version: string): string;
  trayInstall(version: string): string;
  trayPreparing(version: string): string;
  trayDownloading(version: string, percent: number | null): string;
}

const th: NativeMessages = {
  trayOpen: 'เปิดหน้า',
  trayCheckUpdates: 'ตรวจอัปเดต',
  trayQuit: 'ปิดโปรแกรม',
  trayTooltip: 'AION — ทำงานเบื้องหลัง',
  updaterUnavailablePackagedOnly: 'ระบบอัปเดตทำงานในแอปที่ติดตั้งจาก Release',
  updaterUnavailablePlatform: 'รูปแบบการติดตั้งนี้ให้ระบบปฏิบัติการจัดการอัปเดตเอง จึงปิดการอัปเดตอัตโนมัติของ AION',
  updaterUnavailableMacosUnsigned: 'macOS รุ่นนี้ใช้ลายเซ็น ad-hoc จึงติดตั้งอัปเดตทับอัตโนมัติไม่ได้ ข้อมูลเดิมจะยังอยู่',
  updaterDownloadOpenFailed: 'เปิดลิงก์ดาวน์โหลดแพ็กเกจ AION ไม่สำเร็จ',
  updaterDownloadPackage: (version) => `พบแพ็กเกจ AION v${version} สำหรับดาวน์โหลด`,
  trayDownloadPackage: (version) => `ดาวน์โหลดแพ็กเกจ v${version}`,
  trayManualRelease: (version) => `เปิด GitHub Release v${version}`,
  updaterUnavailableTransactionAuthority: 'การอัปเดตอัตโนมัติยังใช้ไม่ได้ เพราะเครื่องนี้ยังไม่มีตัวติดตั้งที่ยืนยันแพ็กเกจ กู้คืนข้อมูล และเปิดแอปใหม่ได้อย่างปลอดภัย',
  updaterUnavailableAionChannel: 'การอัปเดตถูกปิดไว้จนกว่า AION จะมี release feed และ trust root สำหรับลงนามของตนเอง',
  updaterAuthorityChecking: 'กำลังตรวจสอบว่าระบบอัปเดตติดตั้งและกู้คืนได้อย่างปลอดภัยหรือไม่…',
  updaterCheckTitle: 'ตรวจอัปเดต - AION',
  updaterUnavailable: 'การตรวจอัปเดตจะทำงานเมื่อใช้แอปที่ติดตั้งจาก Release แล้ว',
  updaterAlreadyChecking: 'กำลังตรวจอัปเดตอยู่ กรุณารอผลการตรวจสอบ',
  updaterChecking: 'กำลังตรวจหาเวอร์ชันใหม่…',
  updaterCheckFailed: 'ไม่สามารถตรวจอัปเดตได้',
  updaterInstallWaiting: 'รอให้งานที่กำลังทำเสร็จ จากนั้น AION จะหยุด Secure Tunnel ติดตั้งอัปเดต และเปิดแอปใหม่อัตโนมัติ…',
  updaterInstallConfirmTitle: 'ยืนยันการติดตั้งอัปเดต',
  updaterInstallConfirmMessage: (version) => `AION เวอร์ชัน v${version} พร้อมติดตั้งแล้ว ต้องการติดตั้งตอนนี้หรือไม่?`,
  updaterInstallConfirmDetail: 'หลังยืนยัน AION จะรอให้งานที่กำลังทำเสร็จ หยุด Secure Tunnel ติดตั้งโดยไม่ต้องกด Next ในตัวติดตั้ง แล้วเปิดแอปใหม่อัตโนมัติ',
  updaterInstallConfirm: 'ติดตั้งและเปิดใหม่',
  updaterInstallFailedTitle: 'ติดตั้งอัปเดตไม่สำเร็จ',
  updaterInstallFailedMessage: 'AION ยังเปิดอยู่ การติดตั้งอัปเดตไม่สำเร็จ คุณสามารถลองใหม่ได้จากป้ายเวอร์ชัน',
  updaterInstallWaitUnverifiable: 'ยังติดตั้งไม่ได้ เพราะตรวจสอบไม่ได้ว่ามีงานอื่นของ AION กำลังทำอยู่หรือไม่ ปิดหน้าต่างหรือโปรแกรมอื่นที่เชื่อมต่อ AION แล้วกดติดตั้งอีกครั้ง',
  updaterTunnelStopFailedTitle: 'ยังหยุด Secure Tunnel ไม่สำเร็จ',
  updaterTunnelStopFailedMessage: 'ยังติดตั้งอัปเดตไม่ได้ เพราะไม่สามารถยืนยันได้ว่า Secure Tunnel หยุดทำงานแล้ว กรุณาลองอีกครั้ง',
  updaterAvailableTitle: 'พบอัปเดต - AION',
  updaterManualReleaseTitle: 'เปิด Release สำหรับติดตั้ง AION ด้วยตนเอง',
  updaterManualReleaseMessage: (version) => `ข้อมูล Release ที่ลงนามของ AION v${version} ผ่านการตรวจแล้ว ต้องการเปิดหน้า Release ของโครงการหรือไม่?`,
  updaterManualReleaseDetail: 'การติดตั้งนี้อยู่นอก Transaction Authority ของ AION แอปจะไม่ดาวน์โหลดหรือติดตั้งแพ็กเกจ และไม่มีหลักฐานรองรับ Automatic Rollback โปรดตรวจ SHA-256 ใน AION-RELEASE.json และลายเซ็นผู้เผยแพร่ Windows ก่อนติดตั้ง',
  updaterManualReleaseOpen: 'เปิด GitHub Release',
  ok: 'ตกลง',
  cancel: 'ยกเลิก',
  shutdownBlockedTitle: 'AION ยังทำงานอยู่',
  shutdownBlockedMessage: 'ยังยืนยันไม่ได้ว่า Tunnel ที่ AION ดูแลหยุดทำงานแล้ว โปรแกรมจะยังเปิดอยู่ กรุณาตรวจสอบสถานะ Tunnel แล้วลองปิดโปรแกรมอีกครั้ง',
  factoryResetTitle: 'รีเซ็ต AION เป็นค่าเริ่มต้น',
  factoryResetMessage: 'ล้างข้อมูล AION ทั้งหมดบนเครื่องนี้และเริ่มใหม่เหมือนติดตั้งครั้งแรก?',
  factoryResetDetail: 'การรีเซ็ตจะลบฐานข้อมูล การตั้งค่า โปรเจกต์ที่ลงทะเบียน คีย์และ secret, Tunnel profile, backups, logs, cache, ข้อมูลกู้คืน และ First-run state ทั้งหมด ไม่ลบโฟลเดอร์โปรเจกต์จริงของคุณ เมื่อเสร็จ AION จะเปิดใหม่และแสดง Setup Guide',
  factoryResetConfirm: 'ล้างทั้งหมดและเริ่มใหม่',
  logStatus: 'สถานะ',
  logCapturedRowUnavailable: 'ไม่พบรายการที่จับไว้แล้ว',
  logTime: 'เวลา',
  logLevel: 'ระดับ',
  logMessage: 'ข้อความ',
  logSource: 'แหล่งที่มา',
  logWorkspace: 'Workspace',
  logSession: 'Session',
  logTechnical: 'ข้อมูลทางเทคนิค',
  logWorkLogTitle: 'บันทึกการทำงาน',
  logExported: 'เวลาส่งออก',
  logRows: 'จำนวนรายการ',
  updateAvailableStatus: (version) => `พบอัปเดต v${version}`,
  updateAvailableDialog: (version) => `พบ AION v${version}`,
  updateDownloadingStatus: (_version, percent) => `กำลังดาวน์โหลดอัปเดต ${Math.round(percent ?? 0)}%`,
  updateCurrentStatus: (version) => `v${version} เป็นเวอร์ชันล่าสุดแล้ว`,
  updateCurrentDialog: (version) => `AION v${version} เป็นเวอร์ชันล่าสุดแล้ว`,
  updateReadyStatus: (version) => `v${version} พร้อมติดตั้ง — กดที่เวอร์ชันมุมซ้ายบนเพื่ออัปเดต`,
  trayInstall: (version) => `ติดตั้งอัปเดต v${version}`,
  trayPreparing: (version) => `กำลังเตรียมติดตั้ง v${version}`,
  trayDownloading: (version, percent) => `กำลังดาวน์โหลด v${version}${percent === null ? '' : ` ${Math.round(percent)}%`}`,
};

const en: NativeMessages = {
  trayOpen: 'Open AION',
  trayCheckUpdates: 'Check for Updates',
  trayQuit: 'Quit',
  trayTooltip: 'AION — running in background',
  updaterUnavailablePackagedOnly: 'Updates are available in an installed Release build',
  updaterUnavailablePlatform: 'This installation format is updated by the operating system package manager; AION automatic updates are disabled.',
  updaterUnavailableMacosUnsigned: 'This macOS build uses an ad-hoc signature and cannot update in place. Your existing data is preserved.',
  updaterDownloadOpenFailed: 'Could not open the AION package download.',
  updaterDownloadPackage: (version) => `AION v${version} is available to download.`,
  trayDownloadPackage: (version) => `Download v${version} package`,
  trayManualRelease: (version) => `Open GitHub Release v${version}`,
  updaterUnavailableTransactionAuthority: 'Automatic updates are unavailable because this installation does not have a verified installer that can authenticate the package, restore data, and relaunch safely.',
  updaterUnavailableAionChannel: 'Updates are disabled until AION has its own release feed and signing trust root.',
  updaterAuthorityChecking: 'Checking whether the update system can install and recover safely…',
  updaterCheckTitle: 'Check for Updates - AION',
  updaterUnavailable: 'Update checks are available after installing a Release build',
  updaterAlreadyChecking: 'An update check is already running. Please wait for it to finish.',
  updaterChecking: 'Checking for a newer version…',
  updaterCheckFailed: 'Unable to check for updates',
  updaterInstallWaiting: 'Waiting for current work to finish. AION will then stop Secure Tunnel, install the update, and reopen automatically…',
  updaterInstallConfirmTitle: 'Confirm Update Installation',
  updaterInstallConfirmMessage: (version) => `AION version v${version} is ready. Install this update now?`,
  updaterInstallConfirmDetail: 'After you confirm, AION will wait for current work to finish, stop Secure Tunnel, install without requiring any installer clicks, and reopen automatically.',
  updaterInstallConfirm: 'Install and Reopen',
  updaterInstallFailedTitle: 'Update Installation Failed',
  updaterInstallFailedMessage: 'AION is still open because the update could not be installed. Try again from the version badge.',
  updaterInstallWaitUnverifiable: 'The update was not installed because AION could not verify whether other AION sessions are still working. Close other windows or programs connected to AION, then install again.',
  updaterTunnelStopFailedTitle: 'Secure Tunnel Did Not Stop',
  updaterTunnelStopFailedMessage: 'The update cannot be installed yet because AION could not confirm that Secure Tunnel stopped. Please try again.',
  updaterAvailableTitle: 'Update Available - AION',
  updaterManualReleaseTitle: 'Open AION Manual Installer Release',
  updaterManualReleaseMessage: (version) => `The signed release metadata for AION v${version} passed verification. Open the project release page?`,
  updaterManualReleaseDetail: 'Installation is outside AION Transaction Authority. The app will not download or install the package, and automatic rollback is not supported by current evidence. Verify the installer SHA-256 from AION-RELEASE.json and its Windows publisher signature before installing.',
  updaterManualReleaseOpen: 'Open GitHub Release',
  ok: 'OK',
  cancel: 'Cancel',
  shutdownBlockedTitle: 'AION is still running',
  shutdownBlockedMessage: 'The owned tunnel could not be confirmed stopped. AION will remain open; check the tunnel status and retry Quit.',
  factoryResetTitle: 'Reset AION',
  factoryResetMessage: 'Erase all AION data on this device and start again like a fresh installation?',
  factoryResetDetail: 'This deletes the database, settings, registered projects, saved keys and secrets, Tunnel profile, backups, logs, cache, recovery data, and first-run state. Your actual project folders are not deleted. AION will relaunch into the Setup Guide.',
  factoryResetConfirm: 'Erase everything and start over',
  logStatus: 'Status',
  logCapturedRowUnavailable: 'Captured row is no longer available',
  logTime: 'Time',
  logLevel: 'Level',
  logMessage: 'Message',
  logSource: 'Source',
  logWorkspace: 'Workspace',
  logSession: 'Session',
  logTechnical: 'Technical metadata',
  logWorkLogTitle: 'Work Log',
  logExported: 'Exported',
  logRows: 'Rows',
  updateAvailableStatus: (version) => `Update v${version} available`,
  updateAvailableDialog: (version) => `AION v${version} is available`,
  updateDownloadingStatus: (_version, percent) => `Downloading update ${Math.round(percent ?? 0)}%`,
  updateCurrentStatus: (version) => `v${version} is up to date`,
  updateCurrentDialog: (version) => `AION v${version} is up to date`,
  updateReadyStatus: (version) => `v${version} is ready — click the version badge in the top-left to update`,
  trayInstall: (version) => `Install update v${version}`,
  trayPreparing: (version) => `Preparing install v${version}`,
  trayDownloading: (version, percent) => `Downloading v${version}${percent === null ? '' : ` ${Math.round(percent)}%`}`,
};

export function nativeMessages(locale: UiLocale): NativeMessages {
  return locale === 'en' ? en : th;
}

export function localizedUpdateStatusMessage(status: UpdateStatus, locale: UiLocale): string | null {
  const messages = nativeMessages(locale);
  const version = status.availableVersion;
  switch (status.phase) {
    case 'unavailable':
      if (status.message === th.updaterUnavailableAionChannel || status.message === en.updaterUnavailableAionChannel) return messages.updaterUnavailableAionChannel;
      if (status.message === th.updaterUnavailableMacosUnsigned || status.message === en.updaterUnavailableMacosUnsigned) return messages.updaterUnavailableMacosUnsigned;
      if (status.message === th.updaterUnavailableTransactionAuthority || status.message === en.updaterUnavailableTransactionAuthority) return messages.updaterUnavailableTransactionAuthority;
      if (status.message === th.updaterUnavailablePlatform || status.message === en.updaterUnavailablePlatform) return messages.updaterUnavailablePlatform;
      return messages.updaterUnavailablePackagedOnly;
    case 'checking': return messages.updaterChecking;
    case 'available':
      if (status.mode === 'manual' && version !== null) return messages.updaterManualReleaseMessage(version);
      if (status.mode === 'download' && version !== null) return messages.updaterDownloadPackage(version);
      if (status.message === th.updaterUnavailableTransactionAuthority || status.message === en.updaterUnavailableTransactionAuthority) return messages.updaterUnavailableTransactionAuthority;
      return version === null ? messages.updaterChecking : messages.updateAvailableStatus(version);
    case 'downloading': return messages.updateDownloadingStatus(version, status.progressPercent);
    case 'ready':
      return version === null ? status.message : messages.updateReadyStatus(version);
    case 'installing': return messages.updaterInstallWaiting;
    case 'up-to-date': return messages.updateCurrentStatus(status.currentVersion);
    case 'idle': return null;
    case 'error': return status.message;
  }
}
