# Aturan alur mahasiswa: untuk diperiksa Staf Akademik

Setiap baris adalah satu keadaan mahasiswa, satu tindakan, dan hasil yang seharusnya terjadi di aplikasi. Semua baris sudah diuji otomatis dan aplikasi berperilaku persis seperti tertulis. Yang perlu diperiksa: apakah hasil itu memang benar menurut cara kerja SPI.

Cara memeriksa: isi kolom "Setuju?" dengan Ya atau Tidak. Bila Tidak, tulis yang benar di Catatan. Baris bertanda ⚠ belum punya dasar keputusan tertulis, jadi mohon perhatian khusus.


## Status perkuliahan

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 1 | In house | Ubah status ke Training | Staf Akademik | Ditolak: Training dimulai dengan Mulai magang | | |
| 2 | Training | Ubah status ke In house | Staf Akademik | Ditolak: mahasiswa yang kembali dari tempat magang dicatat dengan Kembali dari tempat magang | | |
| 3 | Training | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti; magangnya berakhir (Berhenti) pada tanggal itu | | |
| 4 | Training | Ubah status massal ke In house | Staf Akademik | Dilewati dan disebut di hasil: Training kembali ke In house lewat Kembali dari tempat magang | | |
| 5 | In house | Ubah status ke Cuti tanpa alasan | Staf Akademik | Ditolak: Cuti perlu alasan | | |
| 6 | In house | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti, alasannya disimpan | | |
| 7 | In house | Ubah status ke Cuti dengan alasan, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status dicatat pada harinya | | |
| 8 | In house | Ubah status ke Keluar tanpa alasan | Staf Akademik | Ditolak: Keluar perlu alasan | | |
| 9 | Training | Ubah status ke Keluar dengan alasan | Staf Akademik | Menjadi Keluar (tidak bisa masuk aplikasi lagi); magangnya berakhir (Berhenti) | | |
| 10 | Cuti | Ubah status ke In house | Staf Akademik | Kembali In house, alasan cuti dihapus | | |
| 11 | Keluar | Ubah status ke In house (salah input) | Staf Akademik | Kembali In house | | |
| 12 | Lulus | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Lulus tidak bisa diubah tangan; jalan kembalinya Urungkan unggah laporan atau Urungkan lulus | | |
| 13 | Lulus | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |
| 14 | Training, sudah pindah tempat | Ubah status massal ke Cuti, tanggal sebelum tempat sekarang dimulai | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal mulai tempatnya; mahasiswa lain tetap diubah | | |
| 15 | Menunggu laporan (sudah kembali dari tempat magang hari ini) | Ubah status massal ke Cuti, tanggal sebelum status sekarang dimulai | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal status sekarang; mahasiswa lain tetap diubah | | |
| 16 | Keluar, sudah punya data program lain yang In house | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil: satu mahasiswa hanya punya satu program yang berjalan; mahasiswa lain tetap diubah | | |
| 17 | Training | Ubah Sejak saja di formulir status | Staf Akademik | Ditolak: tanggal Training dicatat lewat Mulai magang, jadi diubah lewat Perbaiki di bagian Magang | | |
| 18 | Cuti | Perbaiki tanggal status | Staf Akademik | Tanggal Cuti dipindah, di antara status sebelum dan sesudahnya | | |
| 19 | Training | Perbaiki tanggal status | Staf Akademik | Ditolak: tanggal Training dicatat lewat Mulai magang, jadi diubah lewat Perbaiki di bagian Magang | | |
| 20 | Lulus | Perbaiki tanggal status | Staf Akademik | Ditolak: tanggal Lulus tidak diperbaiki | | |
| 21 | Naik program | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Naik program tidak diubah tangan | | |
| 22 | Naik program | Ubah status massal ke Keluar | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 23 | In house | Mulai magang dengan tempat magang dan dosen pembimbing | Staf Akademik | Menjadi Training sejak hari Mulai, dengan magang yang berjalan di tempat magang dan dengan dosen pembimbing itu | | |
| 24 | Cuti | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang | | |
| 25 | Naik program | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang | | |
| 26 | Training | Kembali dari tempat magang | Staf Akademik | Menjadi In house pada hari itu; magangnya berakhir Kembali dan menunggu laporan; kelasnya tidak berubah | | |
| 27 | In house | Kembali dari tempat magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa yang sedang magang | | |
| 28 | Menunggu laporan (sudah kembali dari tempat magang) | Kembali dari tempat magang | Staf Akademik | Dilewati dan disebut di hasil: sudah kembali | | |
| 29 | Menunggu laporan (sudah kembali dari tempat magang) | Mulai magang di tempat lain | Staf Akademik | Dilewati dan disebut di hasil: sudah kembali dan menunggu laporan akhir; bila ia pindah tempat, bukan kembali, pakai Urungkan kembali lalu Pindah tempat | | |
| 30 | Menunggu lunas (laporan sudah diterima) | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: laporannya sudah diterima; luluskan setelah biaya kuliah lunas | | |
| 31 | In house sejak hari ini (kembali dari Cuti), belum pernah magang | Mulai magang bertanggal sebelum hari itu | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal status sekarang; mahasiswa lain tetap mulai | | |
| 32 | Training | Pindah tempat ke Hotel B | Staf Akademik | Tetap Training dan magang yang sama; tempat baru dari hari itu | | |
| 33 | Training | Pindah tempat bertanggal sebelum Mulai | Staf Akademik | Dilewati dan disebut di hasil: tanggal pindah harus setelah awal tempat sekarang | | |
| 34 | Training sudah pindah ke Hotel B | Pindah tempat ke Hotel B | Staf Akademik | Dilewati dan disebut di hasil: sudah di tempat itu | | |
| 35 | Training sudah pindah ke Hotel B | Kembali dari tempat magang bertanggal sebelum pindah | Staf Akademik | Dilewati dan disebut di hasil: magang tidak bisa berakhir sebelum tempat sekarang dimulai | | |
| 36 | Training sudah pindah ke Hotel B | Kembali dari tempat magang | Staf Akademik | Menjadi In house; magangnya berakhir Kembali di tempat terakhir dengan kedua tempat tercatat | | |
| 37 | Training | Ganti dosen pembimbing | Staf Akademik | Magang yang berjalan memakai dosen pembimbing baru; tempat dan status tetap | | |
| 38 | In house | Ganti dosen pembimbing | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa yang sedang magang | | |
| 39 | Training | Ganti dosen pembimbing ke dosen pembimbingnya sendiri | Staf Akademik | Tidak berubah, tidak dihitung dan tidak dilewati: tidak ada yang perlu diubah | | |
| 40 | Training, dibimbing dosen ini | Pindah tempat | Dosen pembimbingnya | Tetap Training; tempat magang berganti dari hari itu | | |
| 41 | Training, dibimbing dosen lain | Pindah tempat | Dosen lain | Tidak berubah dan tidak menyebut mahasiswanya: dosen hanya bisa memindahkan mahasiswa bimbingannya | | |
| 42 | Menunggu laporan, dosen pembimbing terakhirnya dosen ini | Pindah tempat | Dosen pembimbingnya | Tidak berubah: dosen hanya memindahkan mahasiswa yang sedang magang | | |
| 43 | Training | Urungkan mulai magang | Staf Akademik | Magangnya dihapus; kembali In house dengan tanggal sejak sebelum Mulai | | |
| 44 | Training dari impor, sudah pindah tempat | Urungkan mulai magang | Staf Akademik | Dilewati dan disebut di hasil: langkah terakhirnya pindah tempat, bukan mulai magang | | |
| 45 | Training dari impor | Urungkan mulai magang | Staf Akademik | Dilewati dan disebut di hasil: magang dari impor tidak dihapus; diperbaiki lewat Perbaiki | | |
| 46 | Training sudah pindah ke Hotel B | Urungkan pindah | Staf Akademik | Tempat terbarunya dihapus; tetap Training di tempat sebelumnya | | |
| 47 | Menunggu laporan (sudah kembali dari tempat magang) | Urungkan kembali | Staf Akademik | Magangnya dibuka lagi; kembali Training sejak Mulai magang | | |
| 48 | Cuti, dan Cuti itu menghentikan magangnya | Urungkan berhenti | Staf Akademik | Magangnya dibuka lagi; kembali Training sejak Mulai magang, alasan cuti dihapus | | |
| 49 | Menunggu laporan, lalu dosen pembimbingnya dinonaktifkan | Urungkan kembali tanpa dosen pembimbing pengganti | Staf Akademik | Dilewati dan disebut di hasil dengan nama dosennya: magangnya tidak dibuka lagi di bawah dosen yang tidak aktif | | |
| 50 | Menunggu laporan, lalu dosen pembimbingnya dinonaktifkan | Urungkan kembali dengan dosen pembimbing pengganti | Staf Akademik | Magangnya dibuka lagi di bawah dosen pengganti; kembali Training sejak Mulai magang | | |
| 51 | Keluar setelah Training, dan mahasiswa itu sudah mulai D2 In house | Urungkan berhenti | Staf Akademik | Dilewati dan disebut di hasil: program lain mahasiswa itu sedang berjalan, jadi tidak kembali Training | | |
| 52 | Menunggu laporan (sudah kembali dari tempat magang) | Urungkan mulai magang (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: langkah magang terakhirnya sudah bukan Mulai | | |
| 53 | Lulus | Urungkan kembali | Staf Akademik | Dilewati dan disebut di hasil: magang mahasiswa Lulus tidak diurungkan; jalan kembalinya Urungkan unggah laporan | | |
| 54 | Lulus setelah kembali dari tempat magang (In house) | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: laporannya sudah diunggah; jalan kembalinya Urungkan unggah laporan | | |
| 55 | Menunggu lunas (laporan sudah diterima) | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: langkah terakhirnya unggah laporan; jalan kembalinya Urungkan unggah laporan | | |
| 56 | Kembali dari tempat magang, lalu Lanjut program | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: program berikutnya sudah dimulai | | |
| 57 | Training | Perbaiki tempat magang | Staf Akademik | Tempat magang diganti di catatan yang sama, tanpa baris riwayat baru; status tetap | | |
| 58 | Lulus | Perbaiki tempat magang | Staf Akademik | Ditolak: magang mahasiswa yang sudah Lulus tidak diubah lagi | | |
| 59 | Training sudah pindah ke Hotel B | Perbaiki tempat pertama menjadi Hotel B | Staf Akademik | Ditolak: dua tempat yang berurutan tidak boleh sama | | |
| 60 | Menunggu laporan (sudah kembali dari tempat magang) | Perbaiki dosen pembimbing ke dosen yang sudah tidak aktif | Staf Akademik | Dosen pembimbing diganti di catatan yang sama: magang yang sudah berakhir boleh mencatat dosen yang kini tidak aktif | | |
| 61 | Training | Perbaiki dosen pembimbing | Staf Akademik | Ditolak: dosen pembimbing magang yang berjalan diganti lewat Ganti dosen pembimbing | | |
| 62 | Cuti, dan Cuti itu menghentikan magangnya | Perbaiki tanggal berhenti di magangnya | Staf Akademik | Ditolak: tanggal berhenti milik status Cuti; ubah lewat Perbaiki pada status Cuti di riwayat status | | |
| 63 | Menunggu laporan (sudah kembali dari tempat magang) | Perbaiki tanggal kembali ke hari lain | Staf Akademik | Tanggal kembali berubah di magangnya, dan status In house yang dimulainya ikut berpindah | | |
| 64 | Menunggu lunas, laporan diterima 20 Okt dan kembali dari tempat magang 15 Okt | Perbaiki tanggal kembali ke 25 Okt (setelah laporan diterima) | Staf Akademik | Ditolak: tanggal kembali pada atau sebelum hari laporannya diterima | | |

## Lulus (syarat lulus: laporan akhir)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 65 | Training, biaya kuliah lunas, belum ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus hari itu; magangnya berakhir Kembali pada hari itu; Menunggu gelombang wisuda berikutnya | | |
| 66 | Menunggu laporan (sudah kembali dari tempat magang), biaya kuliah lunas | Unggah laporan akhir | Staf Akademik | Menjadi Lulus; magangnya tetap berakhir Kembali seperti dicatat; belum ada gelombang terbuka, jadi Menunggu gelombang wisuda berikutnya | | |
| 67 | Training, biaya kuliah lunas, ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan langsung masuk gelombang itu sebagai Belum bayar | | |
| 68 | Training, biaya kuliah belum lunas | Unggah laporan akhir | Staf Akademik | Laporannya diterima dan disimpan; magangnya berakhir Kembali pada hari itu; tetap In house, di daftar Menunggu lunas | | |
| 69 | Training, sudah pindah ke Hotel B | Unggah laporan akhir dengan tanggal kembali sebelum mulai di Hotel B | Staf Akademik | Ditolak sebelum file dikirim ke Drive: tanggal kembali tidak boleh sebelum tempat magangnya sekarang dimulai | | |
| 70 | Menunggu laporan (sudah kembali dari tempat magang) | Unggah laporan akhir dengan tanggal kembali | Staf Akademik | Ditolak sebelum file dikirim ke Drive: kembalinya sudah tercatat; tanggal kembali hanya untuk mahasiswa Training | | |
| 71 | In house, belum pernah magang | Unggah laporan akhir | Staf Akademik | Ditolak: belum magang; mulai magang dulu dengan tanggal Mulai yang sebenarnya, lalu catat Kembali dari tempat magang | | |
| 72 | Cuti | Unggah laporan akhir | Staf Akademik | Ditolak, dengan alasannya | | |
| 73 | Naik program | Unggah laporan akhir | Staf Akademik | Ditolak: program yang ditinggalkan karena Naik program tidak diluluskan | | |
| 74 | Menunggu lunas (laporan sudah diterima) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti, tanggal diterimanya tetap; masih belum lunas, jadi tetap Menunggu lunas | | |
| 75 | Lulus, Belum bayar | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Lulus dan Belum bayar, tanggal lulus tidak berubah | | |
| 76 | Lulus, Batal wisuda | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Hanya filenya yang diganti; tetap Batal wisuda (yang mengembalikannya hanya Ikutkan wisuda lagi) | | |
| 77 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Sudah diwisuda | | |
| 78 | Menunggu lunas, lalu kasir mencatat lunas; ada gelombang terbuka | Luluskan | Staf Akademik | Menjadi Lulus hari ini; masuk gelombang itu sebagai Belum bayar karena laporannya diterima sebelum Pendaftaran tutup | | |
| 79 | Menunggu lunas, biaya kuliah masih belum lunas | Luluskan | Staf Akademik | Dilewati dan disebut di hasil, dengan sisa biaya kuliahnya | | |
| 80 | Menunggu laporan (sudah kembali dari tempat magang) | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: laporan akhirnya belum diterima | | |
| 81 | Training | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: unggah laporan akhir dulu | | |
| 82 | Lulus | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: sudah Lulus | | |

## Urungkan unggah laporan dan Urungkan lulus

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 83 | Lulus dari Training (laporan yang mengakhiri magangnya), Belum bayar | Urungkan unggah laporan | Staf Akademik | Kembali Training dengan tanggal sejaknya semula; magang yang diakhiri laporan berjalan lagi; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 84 | Lulus setelah kembali dari tempat magang (In house), Belum bayar | Urungkan unggah laporan | Staf Akademik | Kembali In house dengan tanggal sejaknya semula (Menunggu laporan); magangnya tetap berakhir Kembali; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 85 | Menunggu lunas (laporan yang mengakhiri magangnya) | Urungkan unggah laporan | Staf Akademik | Kembali Training sejak Mulai magang; magangnya berjalan lagi; laporan ke tempat sampah Drive | | |
| 86 | Lulus lewat Luluskan, Belum bayar | Urungkan lulus | Staf Akademik | Kembali In house, Menunggu lunas; laporannya tetap; data wisuda dihapus | | |
| 87 | Lulus dari Training (laporan yang mengakhiri magangnya) | Urungkan lulus | Staf Akademik | Ditolak: Lulus ini tercatat bersama unggah laporan; pakai Urungkan unggah laporan | | |
| 88 | In house | Urungkan lulus (layar yang belum diperbarui) | Staf Akademik | Ditolak: langkah terakhirnya sudah berubah | | |
| 89 | Menunggu laporan (belum ada laporan) | Urungkan unggah laporan (layar yang belum diperbarui) | Staf Akademik | Ditolak: langkah terakhirnya sudah berubah | | |
| 90 | Lulus lewat Luluskan, biaya wisuda sudah dicentang | Urungkan lulus | Staf Akademik | Ditolak: hapus tanda bayar dulu | | |
| 91 | Lulus dari Training, lalu dosen pembimbingnya dinonaktifkan | Urungkan unggah laporan tanpa dosen pembimbing pengganti | Staf Akademik | Ditolak dengan nama dosennya: magangnya tidak dibuka lagi di bawah dosen yang tidak aktif; pilih dosen pembimbing pengganti | | |
| 92 | Lulus dari Training, lalu dosen pembimbingnya dinonaktifkan | Urungkan unggah laporan dengan dosen pembimbing pengganti | Staf Akademik | Kembali Training sejak Mulai magang; magangnya berjalan lagi di bawah dosen pengganti; laporan ke tempat sampah Drive | | |
| 93 | Lulus lewat Luluskan | Urungkan unggah laporan | Staf Akademik | Ditolak: langkah terakhirnya Luluskan; urungkan lulus dulu, lalu urungkan laporannya | | |
| 94 | Lulus setelah kembali dari tempat magang (In house), lewat unggah laporan | Urungkan lulus | Staf Akademik | Ditolak: Lulus ini tercatat bersama unggah laporan; pakai Urungkan unggah laporan | | |
| 95 | Menunggu lunas, lalu Cuti dan kembali In house | Urungkan unggah laporan | Staf Akademik | Ditolak: langkah terakhirnya sudah bukan unggah laporan | | |
| 96 | Lulus dari Training, lalu data D2 mahasiswa itu dibuat dan berstatus In house | Urungkan unggah laporan | Staf Akademik | Ditolak: satu orang hanya studi di satu program | | |
| 97 | Lulus, Terdaftar (biaya wisuda sudah dicentang) | Urungkan unggah laporan | Staf Akademik | Ditolak: hapus tanda bayar dulu | | |
| 98 | Lulus, Tidak ikut | Urungkan unggah laporan | Staf Akademik | Ditolak: pilih Ikutkan gelombang ini dulu | | |
| 99 | Lulus, sudah punya status alumni (Landbase) | Urungkan unggah laporan | Staf Akademik | Ditolak: hapus status alumni dulu | | |
| 100 | Lulus D1, sudah lanjut ke D2 | Urungkan unggah laporan | Staf Akademik | Ditolak: program D2 dimulai berdasarkan kelulusan D1; urungkan lanjut program dulu | | |
| 101 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Urungkan unggah laporan | Staf Akademik | Ditolak: kehadirannya sudah dicatat di gelombang yang ditutup | | |

## Status wisuda

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 102 | Belum bayar | Tandai sudah bayar | Staf Akademik | Terdaftar: biaya wisuda dicentang dan biaya kuliah lunas | | |
| 103 | Belum bayar, lalu kasir mencatat biaya kuliahnya belum lunas | Tandai sudah bayar | Staf Akademik | Uangnya dicatat; menjadi Biaya kuliah belum lunas, belum terdaftar | | |
| 104 | Tidak ikut, biaya wisuda belum dicentang | Tandai sudah bayar | Staf Akademik | Uangnya dicatat; tetap Tidak ikut | | |
| 105 | Menunggu gelombang wisuda berikutnya (tidak ikut gelombang yang sudah ditutup) | Tandai sudah bayar | Staf Akademik | Dilewati: tanda bayar dicatat setelah masuk gelombang yang dibuka | | |
| 106 | Terdaftar | Tandai sudah bayar | Staf Akademik | Dilewati: biaya wisudanya sudah ditandai dibayar, tidak ada yang diubah | | |
| 107 | Belum bayar; layar lama mengirim data wisuda yang sudah tidak ada | Tandai sudah bayar | Staf Akademik | Dilewati: data wisudanya tidak ditemukan; muat ulang halaman | | |
| 108 | Batal wisuda | Tandai sudah bayar | Staf Akademik | Dilewati: pilih Ikutkan wisuda lagi dulu | | |
| 109 | Terdaftar | Hapus tanda bayar | Staf Akademik | Kembali Belum bayar | | |
| 110 | Batal wisuda, biaya wisuda sudah dicentang | Hapus tanda bayar | Staf Akademik | Tanda bayar dihapus; tetap Batal wisuda | | |
| 111 | Menunggu gelombang wisuda berikutnya, biaya wisuda sudah dicentang | Hapus tanda bayar | Staf Akademik | Tanda bayar dihapus; tetap Menunggu gelombang wisuda berikutnya (tanda bayar orang yang menunggu hanya bisa dihapus) | | |
| 112 | Belum bayar | Hapus tanda bayar | Staf Akademik | Dilewati: biaya wisudanya belum ditandai dibayar, tidak ada yang diubah | | |
| 113 | Sudah diwisuda | Hapus tanda bayar | Staf Akademik | Dilewati: sudah diwisuda; kehadiran salah diperbaiki lewat Koreksi kehadiran | | |
| 114 | Belum bayar | Tidak ikut, dengan alasan | Staf Akademik | Menjadi Tidak ikut | | |
| 115 | Terdaftar | Tidak ikut, dengan alasan (mundur setelah terdaftar) | Staf Akademik | Menjadi Tidak ikut; biaya wisuda tetap tercentang | | |
| 116 | Tidak ikut | Tidak ikut lagi, dengan alasan lain | Staf Akademik | Dilewati: untuk mengganti alasannya, pilih Ikutkan gelombang ini dulu | | |
| 117 | Menunggu gelombang wisuda berikutnya (tidak ikut gelombang yang sudah ditutup) | Tidak ikut, dengan alasan | Staf Akademik | Dilewati: Tidak ikut dicatat setelah masuk gelombang yang dibuka | | |
| 118 | Menunggu gelombang wisuda berikutnya (tidak ikut gelombang yang sudah ditutup) | Ikutkan gelombang ini | Staf Akademik | Dilewati: ia ikut otomatis saat gelombang baru dibuka | | |
| 119 | Tidak ikut | Ikutkan gelombang ini | Staf Akademik | Kembali Belum bayar di gelombang itu; alasannya tetap ada di catatan audit | | |
| 120 | Belum bayar | Ikutkan gelombang ini | Staf Akademik | Dilewati: sudah ikut gelombang ini | | |
| 121 | Belum bayar | Batal wisuda, dengan alasan | Staf Akademik | Menjadi Batal wisuda: keluar dari gelombang dan tidak ikut gelombang mana pun | | |
| 122 | Batal wisuda | Batal wisuda lagi | Staf Akademik | Dilewati: sudah Batal wisuda, tidak ada yang diubah | | |
| 123 | Sudah diwisuda | Batal wisuda | Staf Akademik | Dilewati: sudah diwisuda | | |
| 124 | Batal wisuda, laporannya diterima sebelum Pendaftaran tutup gelombang yang terbuka | Ikutkan wisuda lagi | Staf Akademik | Masuk gelombang itu seperti Lulus yang baru: Belum bayar | | |
| 125 | Belum bayar | Ikutkan wisuda lagi | Staf Akademik | Dilewati: tidak sedang Batal wisuda | | |
| 126 | Tidak ikut | Urungkan tidak ikut | Staf Akademik | Kembali Belum bayar; alasannya hilang dari data wisuda, tetap ada di catatan audit | | |
| 127 | Tidak ikut | Urungkan dengan langkah yang bukan tindakan wisuda | Staf Akademik | Ditolak seluruhnya: langkah itu tidak ditemukan; tidak ada yang diubah | | |
| 128 | Terdaftar | Urungkan tandai sudah bayar | Staf Akademik | Tanda bayar yang sama dihapus: kembali Belum bayar | | |
| 129 | Batal wisuda sewaktu menunggu (belum ada gelombang terbuka), lalu gelombang baru dibuka | Urungkan batal wisuda | Staf Akademik | Masuk gelombang yang baru dibuka seperti Lulus yang baru (laporannya diterima sebelum Pendaftaran tutupnya): Belum bayar | | |
| 130 | Tidak ikut, lalu gelombangnya ditutup (menunggu gelombang wisuda berikutnya) | Urungkan tidak ikut | Staf Akademik | Dilewati: datanya sudah berubah sejak itu | | |
| 131 | Sudah diwisuda (biaya wisuda dicentang di gelombang itu) | Urungkan tandai sudah bayar | Staf Akademik | Dilewati: sudah diwisuda; kehadiran salah diperbaiki lewat Koreksi kehadiran | | |

## Buka dan tutup gelombang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 132 | Menunggu gelombang wisuda berikutnya (tidak ikut gelombang yang sudah ditutup) | Buka gelombang wisuda baru, Pendaftaran tutup belum lewat | Staf Akademik | Masuk gelombang baru: Belum bayar | | |
| 133 | Menunggu gelombang wisuda berikutnya; laporannya diterima hari ini | Buka gelombang wisuda baru dengan Pendaftaran tutup yang sudah lewat | Staf Akademik | Gelombang dibuka; mahasiswa ini tetap menunggu karena laporannya masuk setelah Pendaftaran tutup | | |
| 134 | Belum bayar di gelombang yang terbuka | Buka gelombang wisuda baru | Staf Akademik | Ditolak: tutup dulu gelombang yang terbuka | | |
| 135 | Menunggu: laporannya masuk setelah Pendaftaran tutup gelombang yang terbuka | Ubah gelombang: Pendaftaran tutup dimundurkan melewati hari laporannya | Staf Akademik | Masuk gelombang itu: Belum bayar | | |
| 136 | Belum bayar di gelombang yang terbuka | Ubah gelombang: tanggal upacara sebelum Pendaftaran tutup | Staf Akademik | Ditolak: upacara pada atau setelah Pendaftaran tutup | | |
| 137 | Belum bayar di gelombang yang upacaranya sudah lewat | Ubah gelombang: tanggal upacara dipindah ke hari yang akan datang | Staf Akademik | Ditolak: upacara yang sudah berlangsung tidak dipindah ke depan; gelombangnya ditutup dengan Catat kehadiran dan tutup | | |
| 138 | Gelombang dengan mahasiswa Terdaftar, upacara belum berlangsung | Catat kehadiran dan tutup | Staf Akademik | Ditolak: gelombang ditutup setelah upacara | | |
| 139 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Catat kehadiran dan tutup, mahasiswa ini dicentang hadir | Staf Akademik | Sudah diwisuda di gelombang itu; status alumni menjadi Alumni | | |
| 140 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Catat kehadiran dan tutup, mahasiswa ini tidak dicentang | Staf Akademik | Tidak hadir: menunggu gelombang wisuda berikutnya dengan tanda bayarnya; status alumni menjadi Alumni | | |
| 141 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Belum bayar | Catat kehadiran dan tutup | Staf Akademik | Tidak ikut dengan alasan "belum bayar biaya wisuda": menunggu gelombang wisuda berikutnya; status alumni menjadi Alumni | | |
| 142 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Belum bayar | Catat kehadiran dan tutup, mahasiswa ini dicentang hadir | Staf Akademik | Ditolak: hanya mahasiswa Terdaftar yang bisa ditandai hadir | | |
| 143 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Biaya kuliah belum lunas | Catat kehadiran dan tutup | Staf Akademik | Tidak ikut dengan alasan "biaya kuliah belum lunas": menunggu gelombang wisuda berikutnya dengan tanda bayarnya; gelombangnya tetap ditutup | | |
| 144 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut | Catat kehadiran dan tutup | Staf Akademik | Menunggu gelombang wisuda berikutnya, alasannya tercatat di gelombang itu; status alumni menjadi Alumni | | |
| 145 | Terdaftar, upacara belum berlangsung | Hapus gelombang | Staf Akademik | Gelombang dihapus; mahasiswa ini kembali menunggu dengan tanda bayarnya | | |
| 146 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Hapus gelombang | Staf Akademik | Ditolak: setelah upacara gelombang ditutup dengan kehadirannya | | |
| 147 | Sudah diwisuda (gelombangnya sudah ditutup) | Hapus gelombang | Staf Akademik | Ditolak: gelombang yang ditutup tidak dihapus | | |

## Koreksi kehadiran

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 148 | Sudah diwisuda; belum ada gelombang terbuka | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Tidak hadir: menunggu gelombang wisuda berikutnya dengan tanda bayarnya; status alumni tetap | | |
| 149 | Sudah diwisuda; gelombang wisuda berikutnya sudah dibuka | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Masuk gelombang yang terbuka seperti Ikutkan wisuda lagi: Terdaftar karena tanda bayarnya terbawa | | |
| 150 | Tidak hadir di gelombang yang ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Sudah diwisuda di gelombang itu | | |
| 151 | Tidak ikut karena biaya kuliah belum lunas, lalu kasir mencatat lunas | Koreksi kehadiran menjadi Hadir | Staf Akademik | Sudah diwisuda di gelombang itu (kasir dibaca ulang) | | |
| 152 | Tidak ikut karena biaya kuliah belum lunas | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: Tidak ikut karena biaya kuliah belum lunas hanya dikoreksi menjadi Hadir, setelah kasir mencatat lunas | | |
| 153 | Tidak ikut karena biaya kuliah belum lunas; kasir masih mencatat belum lunas | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: biaya kuliah belum lunas, dengan sisanya | | |
| 154 | Tidak ikut dengan alasan yang diketik staf, sama kata demi kata dengan "biaya kuliah belum lunas" | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: hanya Tidak ikut yang dicatat otomatis saat gelombang ditutup karena biaya kuliah belum lunas yang bisa dikoreksi | | |
| 155 | Tidak ikut (alasan lain) di gelombang yang ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: hanya Tidak ikut karena biaya kuliah belum lunas yang bisa menjadi Hadir | | |
| 156 | Tidak hadir di gelombang yang ditutup, lalu gelombang sesudahnya juga ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: gelombang sesudahnya sudah ditutup | | |
| 157 | Tidak hadir, lalu tanda bayarnya dihapus | Koreksi kehadiran menjadi Hadir | Staf Akademik | ⚠ Ditolak: Hadir perlu biaya wisuda yang ditandai dibayar | | |
| 158 | Tidak hadir, lalu Batal wisuda | Koreksi kehadiran menjadi Hadir | Staf Akademik | ⚠ Ditolak: pilih Ikutkan wisuda lagi dulu | | |
| 159 | Sudah diwisuda (gelombangnya sudah ditutup) | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: kehadirannya sudah tercatat Hadir, tidak ada yang diubah | | |
| 160 | Tidak ikut (alasan lain) di gelombang yang ditutup | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: Tidak ikut tidak dikoreksi menjadi Tidak hadir | | |
| 161 | Terdaftar di gelombang yang upacaranya sudah lewat, belum ditutup | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: kehadirannya dicatat lewat Catat kehadiran dan tutup | | |
| 162 | Sudah diwisuda; layar lama mengirim data wisuda yang tidak ada di gelombang itu | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: mahasiswa itu tidak tercatat di gelombang ini; muat ulang halaman | | |

## Status alumni

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 163 | Lulus, Belum bayar | Ubah status alumni ke Landbase dengan tempat kerja | Staf Akademik | Menjadi Landbase (boleh sebelum wisuda) | | |
| 164 | Lulus, Belum bayar | Ubah status alumni ke Landbase dengan tempat kerja, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status alumni dicatat pada harinya | | |
| 165 | In house | Ubah status alumni ke Landbase | Staf Akademik | Dilewati: status alumni hanya untuk mahasiswa Lulus | | |
| 166 | Sudah diwisuda di gelombang yang ditutup | Hapus status alumni | Staf Akademik | Ditolak: mahasiswa gelombang yang ditutup tetap punya status alumni | | |
| 167 | Tidak hadir di gelombang yang ditutup | Hapus status alumni | Staf Akademik | Ditolak: mahasiswa gelombang yang ditutup tetap punya status alumni, hadir atau tidak | | |
| 168 | Batal wisuda, lalu gelombangnya ditutup (menjadi Alumni) | Hapus status alumni | Staf Akademik | ⚠ Status alumni dihapus: ia tidak tercatat di gelombang yang ditutup | | |

## Program

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 169 | In house D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house dengan NIM yang sama; data D1 menjadi Naik program dan keluar dari kelasnya | | |
| 170 | Cuti D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house; data D1 menjadi Naik program, alasan cuti dihapus | | |
| 171 | Lulus D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 dengan NIM yang sama; data D1 tetap Lulus | | |
| 172 | Training | Lanjut program | Staf Akademik | Ditolak: catat Kembali dari tempat magang dulu | | |
| 173 | Keluar | Lanjut program | Staf Akademik | Ditolak | | |
| 174 | In house D1 | Lanjut program ke D1 | Staf Akademik | Ditolak: program baru harus lebih tinggi | | |
| 175 | In house D1 FBS | Lanjut program ke D2 HK | Staf Akademik | Ditolak: program baru harus di jurusan yang sama | | |
| 176 | In house D1 | Lanjut program ke D3 | Staf Akademik | Boleh melompati satu program; data D1 menjadi Naik program | | |
| 177 | Naik program (D1, sudah lanjut ke D2) | Lanjut program dari data D1 | Staf Akademik | Ditolak | | |
| 178 | Lulus D1, sudah lanjut ke D2 | Lanjut program dari data D1 | Staf Akademik | Ditolak: lanjut program hanya dari data program terbaru | | |
| 179 | In house D1 di kelas A, sudah punya kelas kuliah semester ini | Lanjut program ke D2 | Staf Akademik | Data D1 menjadi Naik program, keluar dari kelas A dan dari kelas kuliahnya mulai semester ini | | |
| 180 | Naik program D1, sudah lanjut ke D2 | Urungkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 kembali In house | | |
| 181 | Lulus D1, sudah lanjut ke D2 | Urungkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 tetap Lulus | | |
| 182 | In house, data pertama (bukan hasil Lanjut program) | Urungkan lanjut program | Staf Akademik | Ditolak: tidak ada lanjut program yang bisa diurungkan | | |
| 183 | Naik program D1, data D2 sudah punya kelas kuliah | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 184 | Naik program D1, data D2 sudah mulai magang | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 185 | Naik program D1, data D2 sudah Cuti | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru bukan In house lagi | | |
| 186 | Naik program | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program data Naik program tidak diubah | | |
| 187 | Lulus | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program | | |
| 188 | In house | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Program berubah | | |
| 189 | In house di kelas A, sudah punya kelas kuliah semester ini | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program hanya bisa dikoreksi sebelum ada kelas kuliah | | |

## Kelas dan mata kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 190 | In house di kelas A, sudah punya kelas kuliah semester ini | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B; keluar dari kelas kuliah kelas A dan masuk ke kelas kuliah kelas B | | |
| 191 | Naik program D1, dulu di kelas A | Pindah ke kelas B | Staf Akademik | Ditolak: data Naik program tidak masuk kelas lagi | | |
| 192 | In house di kelas A, sudah punya kelas kuliah, tidak ada semester aktif | Pindah ke kelas B | Staf Akademik | Ditolak: mulai semester dulu, agar kelas kuliahnya ikut pindah dengan benar | | |
| 193 | In house di kelas A, kelas kuliahnya belum dibuat | Buat kelas kuliah untuk kelas A | Staf Akademik | Mata kuliah dibuat dan mahasiswa In house kelas A masuk ke dalamnya | | |
| 194 | In house di kelas A, kelas kuliahnya belum dibuat, tidak ada semester aktif | Buat kelas kuliah untuk kelas A | Staf Akademik | Ditolak: mulai semester dulu | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 195 | Training di kelas A; kelas kuliah kelas A semester ini dibuat saat ia di tempat magang | Kembali dari tempat magang | Staf Akademik | Menjadi In house dan langsung masuk ke kelas kuliah kelas A semester ini | | |

## Lulus (syarat lulus: laporan akhir)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 196 | Training di kelas A, biaya kuliah lunas | Unggah laporan akhir | Staf Akademik | Lulus dan keluar dari kelas A; kelas A tetap tercatat di Riwayat kelas | | |

## Status perkuliahan

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 197 | In house di kelas A, sudah punya kelas kuliah semester ini | Ubah status ke Cuti | Staf Akademik | Cuti; tetap tercatat di kelas kuliah kelas A semester ini dengan tanda, tapi tidak dihitung dan tidak di KRS | | |
| 198 | Cuti di kelas A, kelas kuliah kelas A semester ini sudah ada | Ubah status ke In house | Staf Akademik | In house dan langsung masuk lagi ke kelas kuliah kelas A semester ini | | |

## Kelas dan mata kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 199 | Cuti di kelas A, kelas kuliah kelas A semester ini sudah ada | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B dan keluar dari kelas kuliah kelas A; masuk ke kelas kuliah kelas B begitu kembali In house | | |

## Siapa boleh melakukan apa

Pengguna dengan peran lain mendapat penolakan. Pimpinan dan calon mahasiswa belum punya tugas di rilis 1, dan mahasiswa belum masuk aplikasi.

**Siapa saja:** Masuk

**Semua pengguna yang sudah masuk:** Keluar dari aplikasi · Ganti kata sandi sendiri

**Admin Sistem:** Tambah pengguna · Ubah atau nonaktifkan pengguna · Atur peran pengguna · Reset kata sandi · Tambah pegawai · Ubah pegawai · Impor pegawai

**Admin Sistem, Staf Akademik:** Atur mata kuliah dosen · Aktifkan atau nonaktifkan dosen

**Staf Akademik:** Tambah jurusan · Ubah jurusan · Hapus jurusan · Tambah ruang · Ubah nama ruang · Hapus ruang · Tambah mata kuliah · Ubah mata kuliah · Hapus mata kuliah · Impor mata kuliah · Atur kurikulum · Impor kurikulum · Tambah kelas · Ubah kelas · Hapus kelas · Impor kelas · Tambah semester · Mulai semester · Nonaktifkan semester · Ubah tanggal semester · Hapus semester · Buat kelas kuliah · Batalkan kelas kuliah ini · Pulihkan kelas kuliah · Atur dosen kelas kuliah · Isi dosen otomatis · Atur jadwal kelas kuliah · Ubah pertemuan · Batalkan pertemuan · Batal dibatalkan (pertemuan) · Kembalikan pertemuan ke jadwal · Hapus pertemuan yang perlu dicek · Tambah mahasiswa ke kelas kuliah · Keluarkan mahasiswa dari kelas kuliah · Tambah mitra · Ubah mitra · Unggah MoU mitra · Tambah mahasiswa · Ubah data atau status mahasiswa · Perbaiki tanggal di riwayat status · Impor mahasiswa · Pratinjau ubah status massal · Ubah status perkuliahan massal · Ubah status alumni · Lanjut program · Urungkan lanjut program · Mulai magang · Kembali dari tempat magang · Pindah tempat · Ganti dosen pembimbing · Urungkan langkah magang terakhir · Perbaiki tempat magang · Perbaiki magang yang sudah berakhir (tanggal berakhir, dosen pembimbing) · Unggah laporan akhir (Lulus bila biaya kuliah lunas) · Luluskan · Urungkan unggah laporan · Urungkan lulus · Tindakan wisuda (Tandai sudah bayar, Hapus tanda bayar, Tidak ikut, Ikutkan gelombang ini, Batal wisuda, Ikutkan wisuda lagi) · Urungkan tindakan wisuda · Buka gelombang wisuda · Ubah gelombang wisuda · Hapus gelombang wisuda (sebelum upacara) · Catat kehadiran dan tutup gelombang wisuda · Koreksi kehadiran

**Staf Akademik, Dosen:** Isi absensi pertemuan

**Dosen:** Dosen memindahkan tempat magang mahasiswa bimbingannya

---

Dasar keputusan tiap baris tercatat di `academic-api/test/transition-table.ts` dan `test/permission-table.ts`. Setelah ada perubahan, buat ulang dokumen ini dengan `node test/render-rule-tables.ts`.
