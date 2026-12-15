#!/bin/bash
set -e

if type update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove '@@EXECUTABLE@@' '@@INSTALL_DIR@@/@@EXECUTABLE@@' || rm -f '@@SYMLINK@@'
else
  rm -f '@@SYMLINK@@'
fi

if [ -f '/etc/apparmor.d/@@EXECUTABLE@@' ]; then
  if command -v apparmor_status >/dev/null 2>&1 && apparmor_status --enabled >/dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove '/etc/apparmor.d/@@EXECUTABLE@@' || true
    fi
  fi
  rm -f '/etc/apparmor.d/@@EXECUTABLE@@'
fi
