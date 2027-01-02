export async function loadSmtpTransporter(nodeVersion = process.versions.node, importNodemailer = () => import('nodemailer')) {
  const majorVersion = Number(nodeVersion.split('.')[0]);
  if (!Number.isInteger(majorVersion) || majorVersion < 20) {
    return {
      transporter: null,
      unavailableReason: `SMTP-уведомления отключены: требуется Node.js 20 или новее, установлена версия ${nodeVersion}.`,
    };
  }

  try {
    const nodemailer = await importNodemailer();
    return { transporter: nodemailer.default, unavailableReason: '' };
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return {
      transporter: null,
      unavailableReason: 'SMTP-уведомления отключены: пакет Nodemailer не установлен.',
    };
  }
}
