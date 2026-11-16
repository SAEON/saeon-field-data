// A logger file can fail in two different ways, and the fix is different for each:
//   - Upload failed: the file never reached the server (no server id yet). The copy stored on the device
//     is sent again.
//   - Parse failed: the server has the file but could not read it. The server reads it again.

export const uploadFailed = f => f.parseState === 'error' && !f.dbId;
export const parseFailed  = f => f.parseState === 'error' && !!f.dbId;

export const failureLabel = f => (f.dbId ? 'Parse failed' : 'Upload failed');

// What to tell the user when the server gave no reason
export const failureHint = f => (f.dbId
  ? 'The file was uploaded but could not be read. Tap ↺ to try again.'
  : 'The file did not reach the server. Tap ↺ to send it again.');

export const retryTitle = f => (f.dbId
  ? 'Read the uploaded file again (no re-upload)'
  : 'Send the file again');
