#!/bin/bash
set -e

if type update-alternatives >/dev/null 2>&1; then
  if [ -L '@@SYMLINK@@' ] && [ -e '@@SYMLINK@@' ] && [ "$(readlink '@@SYMLINK@@')" != '/etc/alternatives/@@EXECUTABLE@@' ]; then
    rm -f '@@SYMLINK@@'
  fi
  update-alternatives --install '@@SYMLINK@@' '@@EXECUTABLE@@' '@@INSTALL_DIR@@/@@EXECUTABLE@@' 100 || ln -sf '@@INSTALL_DIR@@/@@EXECUTABLE@@' '@@SYMLINK@@'
else
  ln -sf '@@INSTALL_DIR@@/@@EXECUTABLE@@' '@@SYMLINK@@'
fi

if [ -f '@@INSTALL_DIR@@/chrome-sandbox' ]; then
  if ! { [ -L /proc/self/ns/user ] && unshare --user true >/dev/null 2>&1; }; then
    chmod 4755 '@@INSTALL_DIR@@/chrome-sandbox' || true
  else
    chmod 0755 '@@INSTALL_DIR@@/chrome-sandbox' || true
  fi
fi

if hash update-mime-database 2>/dev/null; then
  update-mime-database /usr/share/mime || true
fi
if hash update-desktop-database 2>/dev/null; then
  update-desktop-database /usr/share/applications || true
fi

if command -v apparmor_status >/dev/null 2>&1 && apparmor_status --enabled >/dev/null 2>&1 && [ -f '@@INSTALL_DIR@@/resources/apparmor-profile' ]; then
  if apparmor_parser --skip-kernel-load --debug '@@INSTALL_DIR@@/resources/apparmor-profile' >/dev/null 2>&1; then
    cp -f '@@INSTALL_DIR@@/resources/apparmor-profile' '/etc/apparmor.d/@@EXECUTABLE@@'
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --replace --write-cache --skip-read-cache '/etc/apparmor.d/@@EXECUTABLE@@' || true
    fi
  fi
fi
