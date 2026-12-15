# AuthSetting

用户授权设置信息，详情参考[权限](/miniprogram/dev/framework/open-ability/authorize.md)

## 属性

### boolean scope.userInfo

是否授权用户信息，对应接口 [wx.getUserInfo](/minigame/dev/api/open-api/user-info/wx.getUserInfo)

### boolean scope.userLocation

是否授权精确地理位置，对应接口 [wx.getLocation](/minigame/dev/api/location/wx.getLocation), [wx.chooseLocation](/miniprogram/dev/api/location/wx.chooseLocation.md)

### boolean scope.userFuzzyLocation

是否授权模糊地理位置，对应接口 [wx.getFuzzyLocation](/minigame/dev/api/location/wx.getFuzzyLocation)

### boolean scope.address

是否授权通讯地址，已取消此项授权，会默认返回true

### boolean scope.invoiceTitle

是否授权发票抬头，已取消此项授权，会默认返回true

### boolean scope.invoice

是否授权获取发票，已取消此项授权，会默认返回true

### boolean scope.werun

是否授权微信运动步数，对应接口 [wx.getWeRunData](/minigame/dev/api/open-api/werun/wx.getWeRunData)

### boolean scope.record

是否授权录音功能，对应接口 [wx.getRecorderManager](/minigame/dev/api/media/recorder/wx.getRecorderManager)

### boolean scope.writePhotosAlbum

是否授权保存到相册 [wx.saveImageToPhotosAlbum](/minigame/dev/api/media/image/wx.saveImageToPhotosAlbum), [wx.saveVideoToPhotosAlbum](/miniprogram/dev/api/media/video/wx.saveVideoToPhotosAlbum.md)

### boolean scope.camera

是否授权摄像头，对应[[camera](/miniprogram/dev/component/camera.md)]((camera)) 组件

### boolean scope.bluetooth

是否授权蓝牙，对应接口 [wx.openBluetoothAdapter](/minigame/dev/api/device/bluetooth/wx.openBluetoothAdapter)、[wx.createBLEPeripheralServer](/minigame/dev/api/device/bluetooth-peripheral/wx.createBLEPeripheralServer)

### boolean scope.addPhoneContact

是否添加通讯录联系人，对应接口 [wx.addPhoneContact](/miniprogram/dev/api/device/contact/wx.addPhoneContact.md)

### boolean scope.addPhoneCalendar

是否授权系统日历，对应接口 [wx.addPhoneRepeatCalendar](/miniprogram/dev/api/device/calendar/wx.addPhoneRepeatCalendar.md)、[wx.addPhoneCalendar](/miniprogram/dev/api/device/calendar/wx.addPhoneCalendar.md)
