import { apiFetch, apiUrl, vibeToken } from './http';

export interface UploadResponse {
  success: boolean;
  rmRows?: Record<string, unknown>[];
  dlRows?: Record<string, unknown>[];
  error?: string;
}

export async function fetchFromBeats(
  dataType: string,
  signal?: AbortSignal,
): Promise<UploadResponse> {
  let res: Response;
  try {
    res = await apiFetch(`/api/beats/incentive-input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ DataType: dataType }),
      signal,
    });
  } catch {
    return { success: false, error: 'Could not reach the Beats API server. Try uploading the Excel file manually instead.' };
  }
  const text = await res.text();
  if (!text) return { success: false, error: `Server returned empty response (${res.status})` };
  try {
    return JSON.parse(text) as UploadResponse;
  } catch {
    return { success: false, error: `Server error (${res.status}): ${text.slice(0, 200)}` };
  }
}

export function uploadWorkbook(file: File, onUploadProgress?: (fraction: number) => void): Promise<UploadResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', apiUrl('/api/upload'));
    const token = vibeToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onUploadProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      const data = xhr.response as UploadResponse | null;
      if (data && typeof data === 'object') resolve(data);
      else resolve({ success: false, error: `Upload failed (${xhr.status})` });
    };
    xhr.onerror = () =>
      reject(new Error('Could not reach the server. It may be waking up, so please try again in a moment.'));
    xhr.ontimeout = () => reject(new Error('The server took too long to respond. Please try again.'));
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}
