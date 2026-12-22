import { spawn } from 'child_process';

/** Opens the system terminal in a new window. It has nothing to do with the assistant. */
export function openTerminal(folder: string, linuxCommand: string): Promise<void> {
	const options = { cwd: folder, detached: true, stdio: 'ignore' as const };
	return new Promise((resolve, reject) => {
		let child;
		if (process.platform === 'win32') {
			child = spawn('cmd.exe', ['/c', 'start', 'cmd'], { ...options, windowsHide: true });
		} else if (process.platform === 'darwin') {
			child = spawn('open', ['-a', 'Terminal', folder], options);
		} else {
			if (!linuxCommand.trim()) {
				reject(new Error('Set a terminal command in the settings first.'));
				return;
			}
			child = spawn(linuxCommand, { ...options, shell: true });
		}
		child.once('error', reject);
		child.once('spawn', () => {
			child.unref();
			resolve();
		});
	});
}
