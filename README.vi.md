# Stowage

Lịch sử clipboard cho GNOME Shell 50: nhanh, riêng tư, không làm phiền. [English](README.md)

![Bảng lịch sử, kiểu tối và kiểu sáng](docs/images/history.png)

- **Lưu mọi thứ bạn chép**: chữ, chữ có định dạng, liên kết, màu, ảnh, tệp. Chép lại thứ cũ thì nó lên đầu, không
  hiện hai lần.
- **Nhìn là nhận ra**: mã nguồn, câu lệnh, địa chỉ, liên kết, tệp mỗi loại một dấu hiệu; mục đang chọn hiện đầy đủ bên
  cạnh: ảnh lớn, từng dòng mã, màu thật.
- **Xem ảnh cho kỹ**: bấm vào ảnh là mở ra cả màn hình để phóng to, kéo, xoay và lướt qua mọi ảnh đã chép. Ảnh 100
  megapixel cũng mượt như ảnh nhỏ.
- **Gõ là tìm**, không cần dấu: `tieng viet` ra "Tiếng Việt".
- **Dán luôn**: Enter, bấm chuột hoặc bấm số của mục là dán vào cửa sổ đang dùng, đúng phím dán của cửa sổ đó, kể cả terminal.
- **Riêng tư**: nội dung được trình quản lý mật khẩu đánh dấu không bao giờ được lưu; chế độ riêng tư và ứng dụng bị
  loại thì không lưu gì; file chỉ mình bạn đọc được; mục đã xoá được xoá sạch khỏi ổ đĩa.
- **Nền nào cũng đọc được**: bảng lịch sử có nền riêng, nên vẫn rõ chữ khi theme hoặc Blur my Shell làm menu trong suốt.
  Trong suốt nhiều hay ít là do bạn chỉnh.
- **Không làm khựng máy**: lưu trữ, tìm kiếm và xử lý ảnh nằm ở một dịch vụ riêng. Dịch vụ chết, đĩa đầy, dữ liệu
  hỏng hay chép 40 MiB chữ thì GNOME vẫn chạy và thứ vừa chép vẫn còn trong clipboard.

## Cài

Cần GNOME Shell 50 trên Wayland. Tải `.deb` ở [releases](https://github.com/hotamago/stowage/releases), hoặc tự build
(Rust, Node 22, gettext):

```sh
git clone https://github.com/hotamago/stowage && cd stowage
scripts/install.sh          # cài cho riêng bạn, không cần root
```

Đăng xuất rồi đăng nhập lại một lần, sau đó:

```sh
gnome-extensions disable clipboard-indicator@tudmotu.com   # nếu đang dùng: cả hai cùng nghe Super+C
gnome-extensions enable stowage@hotamago.github.io
stowage import                                             # lấy lịch sử và mục ghim cũ, không đụng file của nó
```

Gỡ bằng `scripts/uninstall.sh`; thêm `--purge` để xoá cả lịch sử.

## Phím

**Super+C** mở bảng, rồi cứ gõ để tìm. Mục đang chọn hiện đầy đủ ngay bên cạnh danh sách.

| Phím | |
|---|---|
| Enter | Dán mục đang chọn |
| Ctrl+1 … 9 hoặc Alt+1 … 9 | Dán mục mang số đó |
| Shift+Enter | Dán giữ định dạng |
| Lên, Xuống, Page Up, Page Down, Ctrl+Home, Ctrl+End | Di chuyển |
| Tab, Shift+Tab | Tất cả, đã ghim, chữ, liên kết, ảnh, tệp |
| Phải, Trái | Vào bản xem trước để cuộn, quay lại |
| Ctrl+O, hoặc bấm vào ảnh xem trước | Xem ảnh |
| Ctrl+P | Ghim |
| Delete, Ctrl+Shift+Delete | Xoá mục, hoặc xoá hết trừ mục ghim |
| Ctrl+Z | Hoàn tác từng bước (mỗi bước trong 15 giây) |
| Ctrl+Shift+P | Chế độ riêng tư |
| F1 | Xem các phím này |
| Esc | Lùi một bước: xem trước, tìm kiếm, bảng |

Trong trình xem ảnh:

| Phím | |
|---|---|
| Lăn chuột, chụm hai ngón, + và − | Phóng to, thu nhỏ |
| 0, 1, bấm đúp | Cả ảnh, kích thước gốc, đổi qua lại |
| Kéo chuột, phím mũi tên | Di chuyển ảnh lớn hơn màn hình |
| Trái, Phải, Page Up, Page Down | Ảnh trước, ảnh sau |
| R, Shift+R, H, V | Xoay phải, xoay trái, lật ngang, lật dọc |
| Enter, Delete, Z | Dán, xoá, hoàn tác |
| Esc, hoặc bấm ra ngoài ảnh | Về bảng lịch sử |

Phím tắt, độ trong suốt, giới hạn và các lựa chọn khác nằm trong cửa sổ cài đặt (biểu tượng bánh răng).
