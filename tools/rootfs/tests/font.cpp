// Load the UI font the way firmwareExe does and print its family. No screen is
// needed, so this runs under qemu-arm. Exit status 1 if Qt refuses the font.
#include <QApplication>
#include <QFontDatabase>
#include <QStringList>
#include <cstdio>

int main(int argc, char **argv)
{
    QApplication app(argc, argv, QApplication::Tty);
    int id = QFontDatabase::addApplicationFont(
        "/opt/qt-4.8.6/lib/fonts/code2000.ttf");
    QStringList families = QFontDatabase::applicationFontFamilies(id);
    printf("id %d family %s\n", id, qPrintable(families.join(",")));
    return families.isEmpty();
}
