//! Vault-only storage. Never change permissions on the OS data-directory parent.
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::Path,
};

pub fn directory(path: &Path) -> Result<(), String> {
    if !path.exists() {
        let parent = path.parent().ok_or("Invalid vault directory")?;
        if !parent.exists() {
            directory(parent)?;
        }
    }
    platform::directory(path).map_err(|e| format!("Cannot secure vault directory: {e}"))
}
pub fn open(path: &Path, create: bool) -> Result<File, String> {
    platform::open(path, create).map_err(|e| format!("Cannot securely open vault file: {e}"))
}
pub fn read(path: &Path) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    open(path, false)?
        .take(64 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > 64 * 1024 * 1024 {
        return Err("Vault exceeds the 64 MiB safety limit; original file is unchanged.".into());
    }
    Ok(bytes)
}
pub fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > 64 * 1024 * 1024 {
        return Err(
            "Encrypted vault exceeds the 64 MiB safety limit; existing files are unchanged.".into(),
        );
    }
    let mut file = open(path, true)?; // Exclusive creation, with restrictive permissions already set.
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = result {
        let _ = fs::remove_file(path);
        return Err(error.to_string());
    }
    Ok(())
}
pub fn replace(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use rand::TryRng;
    let mut nonce = [0u8; 16];
    rand::rngs::SysRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| "Operating-system randomness unavailable; replacement cancelled")?;
    let suffix = nonce.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let temporary = path.with_extension(format!("{suffix}.tmp"));
    write_new(&temporary, bytes)?;
    // Verify the destination before replacement; reject links and foreign-owned objects.
    let result = open(path, false).and_then(|file| {
        drop(file);
        fs::rename(&temporary, path).map_err(|e| e.to_string())
    });
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(windows)]
mod platform {
    use std::{
        fs::File,
        io,
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle},
        },
        path::Path,
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::*,
        Security::{Authorization::*, *},
        Storage::FileSystem::*,
        System::Threading::*,
    };
    fn err() -> io::Error {
        io::Error::last_os_error()
    }
    fn denied() -> io::Error {
        io::Error::new(io::ErrorKind::PermissionDenied, "Vault storage must be owned by the current Windows account and cannot be a link. Open LockSix as the original Windows user, without Run as administrator. No ownership takeover or vault deletion was performed.")
    }
    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }
    struct Local(*mut core::ffi::c_void);
    impl Drop for Local {
        fn drop(&mut self) {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
    struct Security {
        descriptor: Local,
        token_user: Vec<usize>,
    }
    impl Security {
        fn new() -> io::Result<Self> {
            unsafe {
                let mut token = null_mut();
                if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                    return Err(err());
                }
                let mut size = 0;
                GetTokenInformation(token, TokenUser, null_mut(), 0, &mut size);
                let mut user = vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
                let success = GetTokenInformation(
                    token,
                    TokenUser,
                    user.as_mut_ptr().cast(),
                    size,
                    &mut size,
                );
                CloseHandle(token);
                if success == 0 {
                    return Err(err());
                }
                let sid = (*(user.as_ptr() as *const TOKEN_USER)).User.Sid;
                let mut sid_text = null_mut();
                if ConvertSidToStringSidW(sid, &mut sid_text) == 0 {
                    return Err(err());
                }
                let _sid_buffer = Local(sid_text.cast());
                let mut len = 0;
                while *sid_text.add(len) != 0 {
                    len += 1;
                }
                let sid_string =
                    String::from_utf16_lossy(std::slice::from_raw_parts(sid_text, len));
                // Protected DACL: exactly one ACE, full access for the current token user.
                let sddl: Vec<u16> = format!("O:{sid_string}D:P(A;;FA;;;{sid_string})")
                    .encode_utf16()
                    .chain(Some(0))
                    .collect();
                let mut descriptor = null_mut();
                if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    1,
                    &mut descriptor,
                    null_mut(),
                ) == 0
                {
                    return Err(err());
                }
                Ok(Self {
                    descriptor: Local(descriptor),
                    token_user: user,
                })
            }
        }
        fn attributes(&self) -> SECURITY_ATTRIBUTES {
            SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: self.descriptor.0,
                bInheritHandle: 0,
            }
        }
        fn sid(&self) -> PSID {
            unsafe { (*(self.token_user.as_ptr() as *const TOKEN_USER)).User.Sid }
        }
        fn enforce(&self, file: &File, directory: bool) -> io::Result<()> {
            unsafe {
                let handle = file.as_raw_handle();
                let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
                if GetFileInformationByHandle(handle, &mut info) == 0 {
                    return Err(err());
                }
                if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                    || (!directory && info.nNumberOfLinks != 1)
                {
                    return Err(denied());
                }
                if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory {
                    return Err(denied());
                }
                let mut owner = null_mut();
                let mut old_sd = null_mut();
                let code = GetSecurityInfo(
                    handle,
                    SE_FILE_OBJECT,
                    OWNER_SECURITY_INFORMATION,
                    &mut owner,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    &mut old_sd,
                );
                if code != 0 {
                    return Err(io::Error::from_raw_os_error(code as i32));
                }
                let _old = Local(old_sd);
                if EqualSid(owner, self.sid()) == 0 {
                    return Err(denied());
                }
                // Never rewrite an existing directory DACL: Windows can propagate
                // inheritance changes into unrelated children (including WebView2).
                if directory {
                    return self.verify_directory(file);
                }
                // Already protected objects need no permission writes.
                if self.verify(file).is_ok() {
                    return Ok(());
                }
                let mut present = 0;
                let mut defaulted = 0;
                let mut acl = null_mut();
                if GetSecurityDescriptorDacl(
                    self.descriptor.0,
                    &mut present,
                    &mut acl,
                    &mut defaulted,
                ) == 0
                    || present == 0
                    || acl.is_null()
                {
                    return Err(denied());
                }
                let code = SetSecurityInfo(
                    handle,
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    acl,
                    null(),
                );
                if code != 0 {
                    return Err(io::Error::from_raw_os_error(code as i32));
                }
                self.verify(file)
            }
        }
        fn verify_directory(&self, file: &File) -> io::Result<()> {
            unsafe {
                let mut acl = null_mut();
                let mut sd = null_mut();
                let code = GetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    &mut acl,
                    null_mut(),
                    &mut sd,
                );
                if code != 0 {
                    return Err(io::Error::from_raw_os_error(code as i32));
                }
                let _sd = Local(sd);
                if acl.is_null() {
                    return Err(denied());
                }
                let mut owner_access = false;
                for index in 0..(*acl).AceCount {
                    let mut ace = null_mut();
                    if GetAce(acl, index as u32, &mut ace) == 0 {
                        return Err(err());
                    }
                    let header = &*(ace as *const ACE_HEADER);
                    if header.AceFlags as u32 & INHERIT_ONLY_ACE != 0 {
                        continue;
                    }
                    if header.AceType != 0 {
                        return Err(io::Error::new(io::ErrorKind::PermissionDenied,"Vault directory has an unsupported access rule. Its permissions were not changed."));
                    }
                    let ace = &*(ace as *const ACCESS_ALLOWED_ACE);
                    let sid = (&ace.SidStart as *const u32).cast_mut().cast();
                    if EqualSid(sid, self.sid()) != 0 {
                        owner_access |= ace.Mask & FILE_ALL_ACCESS == FILE_ALL_ACCESS;
                    } else if IsWellKnownSid(sid, WinLocalSystemSid) == 0
                        && IsWellKnownSid(sid, WinBuiltinAdministratorsSid) == 0
                    {
                        return Err(io::Error::new(io::ErrorKind::PermissionDenied,"Vault directory grants access to another identity. Its permissions were not changed; review only the vault folder with its owner."));
                    }
                }
                if !owner_access {
                    return Err(denied());
                }
                Ok(())
            }
        }
        fn verify(&self, file: &File) -> io::Result<()> {
            unsafe {
                let mut acl = null_mut();
                let mut sd = null_mut();
                let code = GetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    &mut acl,
                    null_mut(),
                    &mut sd,
                );
                if code != 0 {
                    return Err(io::Error::from_raw_os_error(code as i32));
                }
                let _sd = Local(sd);
                let mut control = 0;
                let mut revision = 0;
                if GetSecurityDescriptorControl(sd, &mut control, &mut revision) == 0
                    || control & SE_DACL_PROTECTED == 0
                    || acl.is_null()
                    || (*acl).AceCount != 1
                {
                    return Err(denied());
                }
                let mut ace = null_mut();
                if GetAce(acl, 0, &mut ace) == 0 {
                    return Err(err());
                }
                let ace = &*(ace as *const ACCESS_ALLOWED_ACE);
                if ace.Header.AceType != 0 /* ACCESS_ALLOWED_ACE_TYPE */ || ace.Mask != FILE_ALL_ACCESS || EqualSid((&ace.SidStart as *const u32).cast_mut().cast(), self.sid()) == 0
                {
                    return Err(denied());
                }
                Ok(())
            }
        }
    }
    fn handle(path: &Path, security: &Security, create: bool, directory: bool) -> io::Result<File> {
        unsafe {
            let access = READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES;
            // Directories are validated without permission writes; files are hardened separately.
            let share = if directory {
                0
            } else {
                FILE_SHARE_READ | FILE_SHARE_WRITE
            };
            let h = CreateFileW(
                wide(path).as_ptr(),
                access,
                share,
                &security.attributes(),
                if create { CREATE_NEW } else { OPEN_EXISTING },
                FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
                null_mut(),
            );
            if h == INVALID_HANDLE_VALUE {
                return Err(err());
            }
            let file = File::from_raw_handle(h);
            security.enforce(&file, directory)?;
            if directory {
                return Ok(file);
            }
            drop(file);
            let h = CreateFileW(
                wide(path).as_ptr(),
                GENERIC_READ | GENERIC_WRITE | READ_CONTROL,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            );
            if h == INVALID_HANDLE_VALUE {
                return Err(err());
            }
            let file = File::from_raw_handle(h);
            let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
            if GetFileInformationByHandle(h, &mut info) == 0 {
                return Err(err());
            }
            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.nNumberOfLinks != 1
            {
                return Err(denied());
            }
            security.enforce(&file, false)?;
            Ok(file)
        }
    }
    pub fn directory(path: &Path) -> io::Result<()> {
        let security = Security::new()?;
        unsafe {
            if CreateDirectoryW(wide(path).as_ptr(), &security.attributes()) == 0
                && GetLastError() != ERROR_ALREADY_EXISTS
            {
                return Err(err());
            }
        }
        handle(path, &security, false, true)?;
        Ok(())
    }
    pub fn open(path: &Path, create: bool) -> io::Result<File> {
        handle(path, &Security::new()?, create, false)
    }
    #[cfg(test)]
    pub fn verify(path: &Path) {
        use std::os::windows::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .unwrap();
        let security = Security::new().unwrap();
        if path.is_dir() {
            security.verify_directory(&file).unwrap();
        } else {
            security.verify(&file).unwrap();
        }
    }
    #[cfg(test)]
    pub fn security_snapshot(path: &Path) -> String {
        unsafe {
            use std::os::windows::fs::OpenOptionsExt;
            let file = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .unwrap();
            let mut sd = null_mut();
            let flags =
                OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
            assert_eq!(
                GetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    flags,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    &mut sd
                ),
                0
            );
            let _sd = Local(sd);
            let mut text = null_mut();
            assert_ne!(
                ConvertSecurityDescriptorToStringSecurityDescriptorW(
                    sd,
                    1,
                    flags,
                    &mut text,
                    null_mut()
                ),
                0
            );
            let _text = Local(text.cast());
            let mut len = 0;
            while *text.add(len) != 0 {
                len += 1;
            }
            String::from_utf16_lossy(std::slice::from_raw_parts(text, len))
        }
    }
    #[cfg(test)]
    pub fn allow_everyone_read_for_test(path: &Path) {
        unsafe {
            use std::os::windows::fs::OpenOptionsExt;
            let text: Vec<u16> = (security_snapshot(path) + "(A;;FR;;;WD)")
                .encode_utf16()
                .chain(Some(0))
                .collect();
            let mut sd = null_mut();
            assert_ne!(
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    text.as_ptr(),
                    1,
                    &mut sd,
                    null_mut()
                ),
                0
            );
            let _sd = Local(sd);
            let mut present = 0;
            let mut acl = null_mut();
            let mut defaulted = 0;
            assert_ne!(
                GetSecurityDescriptorDacl(sd, &mut present, &mut acl, &mut defaulted),
                0
            );
            let file = std::fs::OpenOptions::new()
                .access_mode(WRITE_DAC | READ_CONTROL)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .unwrap();
            assert_eq!(
                SetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    acl,
                    null()
                ),
                0
            );
        }
    }
    /// Test fixtures only. A file created by an elevated or admin-token process can be owned by
    /// the Administrators group, not the current account. This sets the owner to the current
    /// token user, the same identity the production check requires. The security checks
    /// themselves are not changed.
    #[cfg(test)]
    pub fn set_owner_to_current_user_for_test(path: &Path) {
        unsafe {
            use std::os::windows::fs::OpenOptionsExt;
            const WRITE_OWNER_ACCESS: u32 = 0x0008_0000;
            const READ_CONTROL_ACCESS: u32 = 0x0002_0000;
            let security = Security::new().unwrap();
            let file = std::fs::OpenOptions::new()
                .access_mode(WRITE_OWNER_ACCESS | READ_CONTROL_ACCESS)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .unwrap();
            assert_eq!(
                SetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    OWNER_SECURITY_INFORMATION,
                    security.sid(),
                    null_mut(),
                    null_mut(),
                    null(),
                ),
                0
            );
        }
    }
    #[cfg(test)]
    pub fn check_simulated_identities(path: &Path) {
        unsafe {
            use std::os::windows::fs::OpenOptionsExt;
            let security = Security::new().unwrap();
            let file = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .unwrap();
            let mut sd = null_mut();
            assert_eq!(
                GetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    OWNER_SECURITY_INFORMATION
                        | GROUP_SECURITY_INFORMATION
                        | DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    &mut sd
                ),
                0
            );
            let _sd = Local(sd);
            let text: Vec<u16> = "S-1-5-21-111111111-222222222-333333333-4567"
                .encode_utf16()
                .chain(Some(0))
                .collect();
            let mut other = null_mut();
            assert_ne!(ConvertStringSidToSidW(text.as_ptr(), &mut other), 0);
            let _other = Local(other);
            let mut manager = std::mem::zeroed();
            assert_ne!(
                AuthzInitializeResourceManager(
                    AUTHZ_RM_FLAG_NO_AUDIT,
                    None,
                    None,
                    None,
                    null(),
                    &mut manager
                ),
                0
            );
            for (sid, allowed) in [(security.sid(), true), (other, false)] {
                let mut context = std::mem::zeroed();
                assert_ne!(
                    AuthzInitializeContextFromSid(
                        AUTHZ_SKIP_TOKEN_GROUPS,
                        sid,
                        manager,
                        null(),
                        LUID {
                            LowPart: 0,
                            HighPart: 0
                        },
                        null(),
                        &mut context
                    ),
                    0
                );
                for desired in [
                    FILE_GENERIC_READ,
                    FILE_GENERIC_WRITE,
                    DELETE,
                    WRITE_DAC,
                    FILE_DELETE_CHILD,
                    FILE_ADD_FILE,
                ] {
                    let request = AUTHZ_ACCESS_REQUEST {
                        DesiredAccess: desired,
                        ..std::mem::zeroed()
                    };
                    let mut granted = 0;
                    let mut error = 0;
                    let mut reply = AUTHZ_ACCESS_REPLY {
                        ResultListLength: 1,
                        GrantedAccessMask: &mut granted,
                        Error: &mut error,
                        ..std::mem::zeroed()
                    };
                    assert_ne!(
                        AuthzAccessCheck(
                            0,
                            context,
                            &request,
                            null_mut(),
                            sd,
                            null(),
                            0,
                            &mut reply,
                            null_mut()
                        ),
                        0
                    );
                    assert_eq!(
                        error == 0,
                        allowed,
                        "Windows Authz result for access mask {desired}"
                    );
                }
                AuthzFreeContext(context);
            }
            AuthzFreeResourceManager(manager);
        }
    }
}

#[cfg(unix)]
mod platform {
    use std::{
        fs::{self, DirBuilder, File, OpenOptions},
        io,
        os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        path::Path,
    };
    fn validate(metadata: &fs::Metadata, directory: bool) -> io::Result<()> {
        if metadata.uid() != unsafe { libc::geteuid() }
            || metadata.file_type().is_symlink()
            || metadata.is_dir() != directory
            || (!directory && (!metadata.is_file() || metadata.nlink() != 1))
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Vault object must be owned by this user and cannot be a link",
            ));
        }
        Ok(())
    }
    pub fn directory(path: &Path) -> io::Result<()> {
        match DirBuilder::new().mode(0o700).create(path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e),
        }
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(path)?;
        validate(&file.metadata()?, true)?;
        file.set_permissions(fs::Permissions::from_mode(0o700))?;
        if file.metadata()?.mode() & 0o777 != 0o700 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Cannot verify directory permissions",
            ));
        }
        Ok(())
    }
    pub fn open(path: &Path, create: bool) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(create)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        validate(&file.metadata()?, false)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        if file.metadata()?.mode() & 0o777 != 0o600 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Cannot verify file permissions",
            ));
        }
        Ok(file)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_creation_replacement_and_collision() {
        let root = std::env::temp_dir().join(format!("sv-private-{}", rand::random::<u64>()));
        directory(&root).unwrap();
        let path = root.join("fixture.svlt");
        write_new(&path, b"encrypted fixture").unwrap();
        assert!(write_new(&path, b"must not overwrite").is_err());
        replace(&path, b"replacement ciphertext").unwrap();
        assert_eq!(read(&path).unwrap(), b"replacement ciphertext");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        #[cfg(windows)]
        {
            platform::verify(&root);
            platform::verify(&path);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn oversized_save_does_not_replace_or_leave_temporary_files() {
        let root = std::env::temp_dir().join(format!("sv-size-{}", rand::random::<u64>()));
        directory(&root).unwrap();
        let path = root.join("vault.svlt");
        write_new(&path, b"previous ciphertext").unwrap();
        assert!(replace(&path, &vec![0; 64 * 1024 * 1024 + 1]).is_err());
        assert_eq!(read(&path).unwrap(), b"previous ciphertext");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn hardlinks_are_rejected_without_changing_target() {
        let root = std::env::temp_dir().join(format!("sv-links-{}", rand::random::<u64>()));
        directory(&root).unwrap();
        let path = root.join("fixture.svlt");
        let alias = root.join("alias");
        write_new(&path, b"fixture").unwrap();
        fs::hard_link(&path, &alias).unwrap();
        assert!(open(&path, false).is_err());
        assert_eq!(fs::read(&alias).unwrap(), b"fixture");
        assert!(replace(&path, b"must not replace linked vault").is_err());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        fs::remove_file(alias).unwrap();
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn existing_files_are_hardened_without_changing_data() {
        let root = std::env::temp_dir().join(format!("sv-existing-{}", rand::random::<u64>()));
        directory(&root).unwrap();
        let path = root.join("legacy.svlt");
        fs::write(&path, b"legacy ciphertext").unwrap();
        #[cfg(windows)]
        platform::set_owner_to_current_user_for_test(&path);
        directory(&root).unwrap();
        assert_eq!(read(&path).unwrap(), b"legacy ciphertext");
        #[cfg(windows)]
        {
            platform::verify(&root);
            platform::verify(&path);
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    #[cfg(windows)]
    fn unsafe_existing_directory_is_refused_without_acl_or_data_changes() {
        let root = std::env::temp_dir().join(format!("sv-refuse-{}", rand::random::<u64>()));
        directory(&root).unwrap();
        platform::allow_everyone_read_for_test(&root);
        let child = root.join("EBWebView");
        fs::create_dir(&child).unwrap();
        let path = root.join("legacy.svlt");
        fs::write(&path, b"unchanged encrypted fixture").unwrap();
        let before = platform::security_snapshot(&root);
        let child_before = platform::security_snapshot(&child);
        assert!(directory(&root).is_err());
        assert_eq!(before, platform::security_snapshot(&root));
        assert_eq!(child_before, platform::security_snapshot(&child));
        assert_eq!(fs::read(&path).unwrap(), b"unchanged encrypted fixture");
        fs::remove_file(path).unwrap();
        fs::remove_dir(child).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    #[cfg(windows)]
    fn windows_isolation_and_child_webview_acl_preservation() {
        let root = std::env::temp_dir().join(format!("sv-isolation-{}", rand::random::<u64>()));
        directory(&root).unwrap();
        let child = root.join("EBWebView");
        fs::create_dir(&child).unwrap();
        let before = platform::security_snapshot(&child);
        directory(&root).unwrap();
        assert_eq!(before, platform::security_snapshot(&child));
        let path = root.join("fixture.svlt");
        write_new(&path, b"ciphertext").unwrap();
        platform::check_simulated_identities(&root);
        platform::check_simulated_identities(&path);
        replace(&path, b"replacement").unwrap();
        platform::check_simulated_identities(&path);
        assert_eq!(before, platform::security_snapshot(&child));
        fs::remove_file(path).unwrap();
        fs::remove_dir(child).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
