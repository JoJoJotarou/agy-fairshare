//go:build windows

package syncer

import (
	"syscall"
	"unicode/utf16"
	"unsafe"
)

const (
	hkeyCurrentUser = uintptr(0x80000001)
	keyQueryValue   = uintptr(0x0001)
	regSZ           = uint32(1)
	regExpandSZ     = uint32(2)
	regDWord        = uint32(4)
	errorMoreData   = uintptr(234)
)

var (
	advapi32        = syscall.NewLazyDLL("advapi32.dll")
	procRegOpenKey  = advapi32.NewProc("RegOpenKeyExW")
	procRegQueryVal = advapi32.NewProc("RegQueryValueExW")
	procRegCloseKey = advapi32.NewProc("RegCloseKey")
)

func loadSystemProxy() systemProxyConfig {
	subKeyPtr, err := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Internet Settings`)
	if err != nil {
		return systemProxyConfig{}
	}
	var hKey syscall.Handle
	r0, _, _ := procRegOpenKey.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subKeyPtr)),
		0,
		keyQueryValue,
		uintptr(unsafe.Pointer(&hKey)),
	)
	if r0 != 0 {
		return systemProxyConfig{}
	}
	defer func() { _, _, _ = procRegCloseKey.Call(uintptr(hKey)) }()

	proxyEnable, ok := queryRegDWORD(hKey, "ProxyEnable")
	if !ok || proxyEnable == 0 {
		return systemProxyConfig{}
	}
	proxyServer, ok := queryRegString(hKey, "ProxyServer")
	if !ok {
		return systemProxyConfig{}
	}
	proxyOverride, _ := queryRegString(hKey, "ProxyOverride")
	return parseWindowsInternetSettings(proxyEnable, proxyServer, proxyOverride)
}

func queryRegDWORD(hKey syscall.Handle, name string) (uint32, bool) {
	namePtr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return 0, false
	}
	var val uint32
	var valType uint32
	dataLen := uint32(unsafe.Sizeof(val))
	r0, _, _ := procRegQueryVal.Call(
		uintptr(hKey),
		uintptr(unsafe.Pointer(namePtr)),
		0,
		uintptr(unsafe.Pointer(&valType)),
		uintptr(unsafe.Pointer(&val)),
		uintptr(unsafe.Pointer(&dataLen)),
	)
	if r0 != 0 || valType != regDWord || dataLen != uint32(unsafe.Sizeof(val)) {
		return 0, false
	}
	return val, true
}

func queryRegString(hKey syscall.Handle, name string) (string, bool) {
	namePtr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return "", false
	}
	var valType uint32
	var dataLen uint32
	r0, _, _ := procRegQueryVal.Call(
		uintptr(hKey),
		uintptr(unsafe.Pointer(namePtr)),
		0,
		uintptr(unsafe.Pointer(&valType)),
		0,
		uintptr(unsafe.Pointer(&dataLen)),
	)
	if r0 != 0 && r0 != errorMoreData {
		return "", false
	}
	if valType != regSZ && valType != regExpandSZ {
		return "", false
	}
	if dataLen == 0 {
		return "", true
	}

	const maxRegBytes = 1 << 20
	for attempt := 0; attempt < 4; attempt++ {
		if dataLen > maxRegBytes {
			return "", false
		}
		buf := make([]uint16, (dataLen+1)/2)
		byteLen := uint32(len(buf) * 2)
		r0, _, _ = procRegQueryVal.Call(
			uintptr(hKey),
			uintptr(unsafe.Pointer(namePtr)),
			0,
			uintptr(unsafe.Pointer(&valType)),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(unsafe.Pointer(&byteLen)),
		)
		if r0 == errorMoreData {
			dataLen = byteLen
			continue
		}
		if r0 != 0 || (valType != regSZ && valType != regExpandSZ) {
			return "", false
		}
		nUnits := int(byteLen / 2)
		if nUnits > len(buf) {
			nUnits = len(buf)
		}
		u16 := buf[:nUnits]
		for i, c := range u16 {
			if c == 0 {
				u16 = u16[:i]
				break
			}
		}
		return string(utf16.Decode(u16)), true
	}
	return "", false
}
