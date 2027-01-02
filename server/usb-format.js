const volumeLabelLimits = {
  ntfs: 128,
  ext4: 16,
  exfat: 15,
};

export function validateUsbVolumeLabel(format, label) {
  if (!Object.hasOwn(volumeLabelLimits, format)) {
    const error = new Error('Выберите NTFS, ext4 или exFAT.');
    error.status = 400;
    throw error;
  }
  if (typeof label !== 'string' || label.length === 0 || label !== label.trim() || /[\u0000-\u001f\u007f]/u.test(label)) {
    const error = new Error('Укажите метку тома без управляющих символов и пробелов по краям.');
    error.status = 400;
    throw error;
  }
  const length = format === 'ext4' ? Buffer.byteLength(label, 'utf8') : label.length;
  if (length > volumeLabelLimits[format]) {
    const limit = format === 'ext4' ? '16 байт UTF-8' : `${volumeLabelLimits[format]} символов`;
    const error = new Error(`Метка тома ${format.toUpperCase()} должна занимать не более ${limit}.`);
    error.status = 400;
    throw error;
  }
  return label;
}
