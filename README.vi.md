# Stowage

Lịch sử clipboard cho GNOME Shell 50: nhanh, riêng tư, không làm phiền. [English](README.md)

![Bảng lịch sử, kiểu tối và kiểu sáng](docs/images/history.png)

- **Lưu mọi thứ bạn chép**: chữ, chữ có định dạng, liên kết, màu, ảnh, tệp. Chép lại thứ cũ thì nó lên đầu, không
  hiện hai lần.
- **Gõ là tìm**, không cần dấu: `tieng viet` ra "Tiếng Việt".
- **Dán luôn**: chọn một mục là dán vào cửa sổ đang dùng, đúng phím dán của cửa sổ đó, kể cả terminal.
- **Riêng tư**: nội dung được trình quản lý mật khẩu đánh dấu không bao giờ được lưu; chế độ riêng tư và ứng dụng bị
  loại thì không lưu gì; file chỉ mình bạn đọc được; mục đã xoá được xoá sạch khỏi ổ đĩa.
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

**Super+C** mở bảng, rồi cứ gõ để tìm.

| Phím | |
|---|---|
| Enter, Ctrl+1 … 9 | Dán mục đang chọn, hoặc một trong chín mục đầu |
| Shift+Enter | Dán giữ định dạng |
| Lên, Xuống, Page Up, Page Down, Ctrl+Home, Ctrl+End | Di chuyển |
| Tab, Shift+Tab | Tất cả, đã ghim, chữ, liên kết, ảnh, tệp |
| Phải, Trái | Xem toàn bộ mục, quay lại |
| Ctrl+P | Ghim |
| Delete, Ctrl+Z | Xoá, hoàn tác (trong 15 giây) |
| Esc | Lùi một bước: chi tiết, tìm kiếm, bảng |

Phím tắt, giới hạn và các lựa chọn khác nằm trong cửa sổ cài đặt (biểu tượng bánh răng).
