export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
  let i = Math.floor(Math.log(bytes) / Math.log(k));
  let value = Math.round(bytes / Math.pow(k, i) * 100) / 100;
  if (i >= 0 && i < sizes.length - 1 && value === k) {
    i++;
    value = Math.round(bytes / Math.pow(k, i) * 100) / 100;
  }
  return value + ' ' + sizes[i];
}
